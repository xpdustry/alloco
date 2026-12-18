/** Storage abstraction for volume backups across local directories and S3-compatible buckets. All operations refuse to run inside a write transaction. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as Bounded from "#fibers/Bounded.ts";
import * as TxScope from "#locks/TxScope.ts";

import {
  type Body,
  type Destination,
  digester,
  type ObjectInfo,
  type Written,
} from "./Destination.ts";
import {
  BackupCorrupt,
  type BackupDestinationInvalid,
  BackupNotFound,
  type BackupStoreError,
} from "./Errors.ts";
import * as LocalStore from "./LocalStore.ts";
import type * as S3Reach from "./S3Reach.ts";
import * as S3Store from "./S3Store.ts";

type Failure = BackupStoreError | BackupDestinationInvalid;

interface Shape {
  /** Writes `body` atomically under `key`; deletes or aborts without committing if `expectedSha256` does not match. */
  readonly put: <E = never>(
    destination: Destination,
    key: string,
    body: Body<E>,
    expectedSha256?: string,
  ) => Effect.Effect<Written, Failure | BackupCorrupt | E>;
  readonly get: (
    destination: Destination,
    key: string,
  ) => Stream.Stream<Uint8Array, Failure | BackupNotFound>;
  /**
   * Streams a local file another process still appends to, or has yet to create, and ends with it
   * once `finished` succeeds. Gives whole S3 parts until then.
   */
  readonly follow: (
    destination: Extract<Destination, { readonly kind: "local" }>,
    key: string,
    finished: Effect.Effect<void>,
  ) => Stream.Stream<Uint8Array, Failure | BackupNotFound>;
  readonly head: (
    destination: Destination,
    key: string,
  ) => Effect.Effect<Option.Option<ObjectInfo>, Failure>;
  /** Idempotent: succeeds if `key` does not exist. */
  readonly remove: (destination: Destination, key: string) => Effect.Effect<void, Failure>;
  readonly list: (
    destination: Destination,
    prefix?: string,
  ) => Effect.Effect<ReadonlyArray<ObjectInfo>, Failure>;
  /**
   * Cleans up interrupted local temp files and abandoned S3 multipart uploads under the
   * destination prefix, sparing active `put`s. Aborts external S3 uploads only if `owns(key)` is
   * true and they exceed `uploadTimeout`. Returns cleaned keys.
   */
  readonly sweepStaging: (
    destination: Destination,
    owns: (key: string) => boolean,
  ) => Effect.Effect<ReadonlyArray<string>, Failure>;
  /**
   * Checks the object `put` wrote is what the destination keeps, failing with `BackupCorrupt`
   * otherwise. A local archive is read back whole and hashed. An S3 object is not downloaded:
   * the bucket checked every part against its signed `x-amz-content-sha256` as it arrived, so a
   * `HEAD` checks the object still has the written length and the `ETag` `put` got back.
   */
  readonly verify: (
    destination: Destination,
    key: string,
    written: Written,
  ) => Effect.Effect<void, Failure | BackupNotFound | BackupCorrupt>;
}

/** Stores quote an ETag or not, and may mark it weak (RFC 9110 §8.8.3); the tag is what is inside. */
const bareTag = (etag: string) =>
  Str.trim(etag)
    .replace(/^W\//u, "")
    .replace(/^"(.*)"$/u, "$1");

export class BackupStore extends Context.Service<BackupStore, Shape>()(
  "alloco/backup-store/BackupStore",
) {}

const outside = (operation: string) => TxScope.assertOutsideWriteTx(`BackupStore.${operation}`);

const make = Effect.fn("BackupStore.make")(function* (
  limits?: Partial<S3Store.Limits>,
  reach?: S3Reach.Reach,
) {
  const s3 = yield* S3Store.make(limits, reach);
  /** Count of in-flight `put`s per `(destination, key)` spared by `sweepStaging`. */
  const writing = new Map<string, number>();
  /** Multipart upload IDs started and finished by this process; aborted on sweep regardless of age, forgotten once absent from listings. */
  const ended = new Map<string, Set<string>>();
  const s3Place = (destination: Destination) =>
    destination.kind === "local"
      ? `local ${destination.root}`
      : `s3 ${destination.endpoint} ${destination.bucket} ${destination.prefix}`;
  const placeOf = (destination: Destination, key: string) =>
    destination.kind === "local"
      ? `local ${destination.root} ${key}`
      : `s3 ${destination.endpoint} ${destination.bucket} ${destination.prefix} ${key}`;
  const track = (place: string, delta: number) =>
    Effect.sync(() => {
      const count = (writing.get(place) ?? 0) + delta;
      if (count > 0) writing.set(place, count);
      else writing.delete(place);
    });

  const put: Shape["put"] = (destination, key, body, expectedSha256) => {
    const begun: Array<string> = [];
    return Effect.andThen(
      outside("put"),
      Effect.acquireUseRelease(
        track(placeOf(destination, key), 1),
        () =>
          destination.kind === "local"
            ? LocalStore.put(destination.root, key, body, expectedSha256)
            : s3.put(destination, key, body, expectedSha256, (id) => begun.push(id)),
        () =>
          Effect.andThen(
            track(placeOf(destination, key), -1),
            Effect.sync(() => {
              if (begun.length === 0) return;
              const place = s3Place(destination);
              const known = ended.get(place) ?? new Set<string>();
              for (const id of begun) known.add(id);
              ended.set(place, known);
            }),
          ),
      ),
    );
  };

  const sweepStaging: Shape["sweepStaging"] = (destination, owns) => {
    const busy = (key: string) => writing.has(placeOf(destination, key));
    if (destination.kind === "local") {
      return Effect.andThen(outside("sweepStaging"), LocalStore.sweep(destination.root, busy));
    }
    const place = s3Place(destination);
    const known = ended.get(place) ?? new Set<string>();
    return Effect.andThen(
      outside("sweepStaging"),
      s3.sweepUploads(destination, { dead: (id) => known.has(id), busy, owns }).pipe(
        Effect.tap(({ listed }) =>
          Effect.sync(() => {
            const still = new Set(listed);
            for (const id of known) if (!still.has(id)) known.delete(id);
            if (known.size === 0) ended.delete(place);
          }),
        ),
        Effect.map(({ swept }) => swept),
      ),
    );
  };

  const get: Shape["get"] = (destination, key) =>
    Stream.unwrap(
      Effect.as(
        outside("get"),
        destination.kind === "local"
          ? LocalStore.get(destination.root, key)
          : s3.get(destination, key),
      ),
    );

  const follow: Shape["follow"] = (destination, key, finished) =>
    Stream.unwrap(
      Effect.as(
        outside("follow"),
        LocalStore.follow(destination.root, key, S3Store.PART_BYTES, finished),
      ),
    );

  const readBack = Effect.fn("BackupStore.readBack")(function* (
    destination: Destination,
    key: string,
    written: Written,
  ) {
    const digest = digester();
    yield* Bounded.each(get(destination, key), (chunk) => Effect.sync(() => digest.update(chunk)));
    const read = digest.finish();
    if (read.bytes !== written.bytes || read.sha256 !== written.sha256) {
      return yield* BackupCorrupt.make({
        key,
        expected: `${written.bytes} bytes, sha256 ${written.sha256}`,
        actual: `${read.bytes} bytes, sha256 ${read.sha256}`,
      });
    }
  });

  const headCheck = Effect.fn("BackupStore.headCheck")(function* (
    destination: Extract<Destination, { readonly kind: "s3" }>,
    key: string,
    written: Written,
  ) {
    const found = yield* s3.head(destination, key);
    if (Option.isNone(found)) return yield* BackupNotFound.make({ key });
    const { bytes, etag } = found.value;
    const sameTag =
      written.etag === undefined || etag === undefined || bareTag(etag) === bareTag(written.etag);
    if (bytes !== written.bytes || !sameTag) {
      return yield* BackupCorrupt.make({
        key,
        expected: `${written.bytes} bytes, ETag ${written.etag ?? "unnamed"}`,
        actual: `${bytes} bytes, ETag ${etag ?? "unnamed"}`,
      });
    }
  });

  const verify: Shape["verify"] = (destination, key, written) =>
    Effect.andThen(
      outside("verify"),
      destination.kind === "local"
        ? readBack(destination, key, written)
        : headCheck(destination, key, written),
    );

  return BackupStore.of({
    put,
    get,
    follow,
    head: (destination, key) =>
      Effect.andThen(
        outside("head"),
        destination.kind === "local"
          ? LocalStore.head(destination.root, key)
          : s3.head(destination, key),
      ),
    remove: (destination, key) =>
      Effect.andThen(
        outside("remove"),
        destination.kind === "local"
          ? LocalStore.remove(destination.root, key)
          : s3.remove(destination, key),
      ),
    list: (destination, prefix) =>
      Effect.andThen(
        outside("list"),
        destination.kind === "local"
          ? LocalStore.list(destination.root, prefix)
          : s3.list(destination, prefix),
      ),
    verify,
    sweepStaging,
  });
});

/** Builds `BackupStore` with custom S3 limits and reachability policy (default blocks loopback and link-local endpoints). */
export const layerWith = (limits?: Partial<S3Store.Limits>, reach?: S3Reach.Reach) =>
  Layer.effect(BackupStore, make(limits, reach));

export const layer = layerWith();
