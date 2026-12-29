/**
 * Copies the node's verified `alloco.db` backups to the bucket its settings name. It runs beside
 * the local backups and only reads them, so a bucket that is down never delays or fails one.
 */
import { type Access, System as Wire } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { type Destination, prefixed } from "#backups/store/BackupDestination.ts";
import { BackupStore } from "#backups/store/BackupStore.ts";
import { BackupStoreError } from "#backups/store/BackupStoreErrors.ts";
import * as Wakes from "#domains/Wakes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { installationId, ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as BackupManifests from "./BackupManifests.ts";
import { databaseKey, Manifest, manifestKey, newestFirst } from "./BackupManifests.ts";
import { NodeSettings, type OffsiteTarget, shownTarget } from "./NodeSettings.ts";
import { SystemBackupFailed } from "./SystemErrors.ts";

const CHECK_EVERY = Duration.hours(1);
const HELD_RECHECK = Duration.minutes(1);
const TEST_TIMEOUT = Duration.seconds(45);
const MAX_MANIFEST_BYTES = 64 * 1024;
const READ: Access.Action = "system.read";

/** `installation.offsite_backups_json`: what the last pass over the current destination found. */
export const State = Schema.Struct({
  checkedAt: Schema.Int,
  copies: Schema.Int,
  newest: Schema.NullOr(Manifest),
  problem: Schema.NullOr(Schema.Struct({ since: Schema.Int, detail: Schema.String })),
});
export type State = typeof State.Type;

const StateJson = Schema.fromJsonString(State);
const encodeState = Schema.encodeEffect(StateJson);

const readState = ReadSql.use((sql) =>
  sql`SELECT offsite_backups_json AS state FROM installation WHERE singleton = 1`.pipe(
    Rows.one(Schema.Struct({ state: Schema.NullOr(StateJson) })),
    Effect.map(({ state }) => state),
  ),
);

/** The newest `keep` of each kind, newest first. */
const newestOf = (manifests: ReadonlyArray<Manifest>, keep: number) => {
  const sorted = Arr.sort(manifests, newestFirst);
  const kept = Arr.flatMap(Wire.SystemBackupKind.literals, (kind) =>
    Arr.take(
      Arr.filter(sorted, (manifest) => manifest.kind === kind),
      keep,
    ),
  );
  return Arr.sort(kept, newestFirst);
};

const SHOWN = new Set(["BackupStoreError", "BackupDestinationInvalid", "BackupCorrupt"]);

const detailOf = (error: { readonly _tag: string; readonly message: string }) =>
  SHOWN.has(error._tag)
    ? error.message
    : "The upload could not be completed. Check the node logs for details.";

export const make = Effect.fn("OffsiteBackups.make")(function* (options: {
  readonly local: Destination;
  readonly manifests: Effect.Effect<ReadonlyArray<Manifest>, SystemBackupFailed>;
  readonly held: Effect.Effect<boolean>;
}) {
  const store = yield* BackupStore;
  const authorizer = yield* Authorizer;
  const settings = yield* NodeSettings;
  const secrets = yield* Secrets;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const installation = yield* installationId;
  /** `wake` has the scheduler run a pass now, as after a backup or a settings change. */
  const { wake, next } = yield* Wakes.make;
  const target = Effect.map(settings.current, ({ systemBackupS3 }) => systemBackupS3);

  /** Each installation has its own folder, so nodes sharing a bucket never prune each other. */
  const folderIn = (prefix: string) => prefixed(prefix, installation);

  const open = Effect.fnUntraced(function* (to: OffsiteTarget) {
    const { secret, accessKeyId, prefix, ...bucket } = to;
    const secretAccessKey = yield* secrets.decryptVersion(secret);
    const destination: Destination = {
      kind: "s3",
      ...bucket,
      prefix: folderIn(prefix),
      credentials: { accessKeyId, secretAccessKey },
    };
    return destination;
  });

  /** `None` for a manifest that is gone, unreadable, or about another backup than its name says. */
  const readManifest = Effect.fnUntraced(function* (destination: Destination, id: string) {
    const bytes = yield* Stream.mkUint8Array(store.get(destination, manifestKey(id))).pipe(
      Effect.asSome,
      Effect.catchTags({ BackupNotFound: () => Effect.succeedNone }),
    );
    if (Option.isNone(bytes)) return Option.none<Manifest>();
    const decoded = BackupManifests.decode(new TextDecoder().decode(bytes.value));
    const manifest = yield* Effect.option(decoded);
    return Option.filter(manifest, (found) => found.id === id && found.object === databaseKey(id));
  });

  /** A manifest is uploaded last, so a copy counts only with both files. `strays` are lone halves. */
  const copiesIn = Effect.fn("OffsiteBackups.copiesIn")(function* (destination: Destination) {
    const objects = yield* store.list(destination);
    const sizes = new Map(Arr.map(objects, ({ key, bytes }) => [key, bytes] as const));
    const paired: Array<string> = [];
    const strays: Array<string> = [];
    for (const key of sizes.keys()) {
      const part = BackupManifests.partOf(key);
      if (part === undefined) continue;
      const { id, isManifest } = part;
      if (!sizes.has(isManifest ? databaseKey(id) : manifestKey(id))) strays.push(key);
      else if (isManifest && (sizes.get(key) ?? 0) <= MAX_MANIFEST_BYTES) paired.push(id);
    }
    const found = yield* Effect.forEach(paired, (id) => readManifest(destination, id), {
      concurrency: 4,
    });
    const copies = Arr.filter(
      Arr.getSomes(found),
      ({ object, sizeBytes }) => sizes.get(object) === sizeBytes,
    );
    return { copies: Arr.sort(copies, newestFirst), strays };
  });

  /** Gives the manifest back once the bucket has both files. */
  const upload = Effect.fn("OffsiteBackups.upload")(function* (
    destination: Destination,
    manifest: Manifest,
  ) {
    const key = databaseKey(manifest.id);
    const body = store.get(options.local, manifest.object);
    const written = yield* store.put(destination, key, body, manifest.sha256);
    yield* store.verify(destination, key, written).pipe(
      Effect.catchTags({
        BackupNotFound: () =>
          BackupStoreError.make({
            operation: "verify",
            key,
            detail: "the bucket does not have the object it just accepted",
          }),
      }),
    );
    const text = yield* Effect.orDie(BackupManifests.encode({ ...manifest, object: key }));
    yield* store.put(destination, manifestKey(manifest.id), new TextEncoder().encode(text));
    return manifest;
  });

  const pass = Effect.fn("OffsiteBackups.pass")(function* (to: OffsiteTarget) {
    const destination = yield* open(to);
    // First, so that uploads which keep failing do not pile up their parts.
    yield* store
      .sweepUploads(destination, (key) => BackupManifests.partOf(key) !== undefined)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("the bucket's unfinished uploads could not be cleared", error),
        ),
      );
    const { copies, strays } = yield* copiesIn(destination);
    const stored = new Set<string>(Arr.map(copies, ({ id }) => id));
    const isMissing = ({ id }: Manifest) => !stored.has(id);
    const local = yield* options.manifests;
    const keep = yield* settings.keepSystemBackups;
    const missing = Arr.filter(
      newestOf([...copies, ...Arr.filter(local, isMissing)], keep),
      isMissing,
    );
    const uploads = yield* Effect.forEach(
      missing,
      (manifest) =>
        upload(destination, manifest).pipe(
          Effect.asSome,
          // Pruned or deleted on the node since it was listed.
          Effect.catchTags({ BackupNotFound: () => Effect.succeedNone }),
        ),
      { concurrency: 1 },
    );
    // Counts only what is in the bucket, so a backup that was not uploaded never replaces a copy.
    const kept = newestOf([...copies, ...Arr.getSomes(uploads)], keep);
    const surplus = copies.flatMap((copy) =>
      kept.includes(copy) ? [] : [databaseKey(copy.id), manifestKey(copy.id)],
    );
    const left = Arr.filter(strays, (key) => !Arr.some(missing, ({ id }) => key.startsWith(id)));
    yield* Effect.forEach([...surplus, ...left], (key) => store.remove(destination, key), {
      concurrency: 1,
      discard: true,
    });
    return { copies: kept.length, newest: Option.getOrNull(Arr.head(kept)) };
  });

  /** One pass over the bucket. A failure is recorded for Node Health, never thrown at a backup. */
  const syncOnce = Effect.gen(function* () {
    const to = yield* target;
    if (to === null) return;
    const outcome = yield* Effect.result(pass(to));
    const checkedAt = yield* Clock.currentTimeMillis;
    const before = yield* readDb.read(readState);
    let state: State;
    if (outcome._tag === "Success") {
      state = { checkedAt, ...outcome.success, problem: null };
    } else {
      yield* Effect.logWarning("off-site system backup failed", outcome.failure);
      state = {
        checkedAt,
        copies: before?.copies ?? 0,
        newest: before?.newest ?? null,
        problem: {
          since: before?.problem?.since ?? checkedAt,
          detail: detailOf(outcome.failure),
        },
      };
    }
    const json = yield* Effect.orDie(encodeState(state));
    yield* commits.commit(
      Effect.gen(function* () {
        // The destination changed during the pass: this says nothing about the new one.
        const current = yield* target;
        if (!Equal.equals(current, to)) return { result: undefined };
        const sql = yield* WriteSql;
        yield* sql`UPDATE installation SET offsite_backups_json = ${json} WHERE singleton = 1`;
        const changed = resourceChanged({
          scope: "node",
          resourceId: null,
          revision: null,
          kind: "node_health",
          now: checkedAt,
        });
        return { result: undefined, events: [changed] };
      }),
    );
  });

  const schedule = Effect.gen(function* () {
    if (yield* options.held) return yield* Effect.sleep(HELD_RECHECK);
    yield* syncOnce.pipe(
      Effect.catchCause((cause) => Effect.logError("off-site system backup pass failed", cause)),
    );
    yield* Effect.timeoutOption(next, CHECK_EVERY);
  }).pipe(Loops.forever, Background.forkScoped, Effect.asVoid);

  /** What the last pass found in the bucket. */
  const status = (principal: Principal) =>
    authorizer
      .read(principal, (viewer) => Effect.andThen(viewer.require(READ, {}), readState))
      .pipe(
        Effect.zipWith(target, ({ value: state }, to): Wire.OffsiteBackups => {
          const newest = state?.newest ?? null;
          const problem = state?.problem ?? null;
          return {
            destination: to === null ? null : shownTarget(to),
            folder: `${folderIn(to?.prefix ?? "")}/`,
            checkedAt: state === null ? null : DateTime.makeUnsafe(state.checkedAt),
            newest: newest === null ? null : BackupManifests.wireOf(newest),
            copies: state?.copies ?? 0,
            problem:
              problem === null
                ? null
                : { since: DateTime.makeUnsafe(problem.since), detail: problem.detail },
          };
        }),
      );

  const configured = Effect.flatMap(target, (to) =>
    to === null
      ? Effect.fail(
          Conflict.make({
            code: "backup_destination_invalid",
            detail:
              "Off-site database backups are not configured. Set the node setting systemBackupS3 first.",
          }),
        )
      : Effect.orDie(open(to)),
  );

  /** The copies in the bucket now, newest first. */
  const list = Effect.fn("OffsiteBackups.list")(function* (principal: Principal) {
    yield* authorizer.read(principal, (viewer) => viewer.require(READ, {}));
    const destination = yield* configured;
    const { copies } = yield* copiesIn(destination).pipe(
      Effect.mapError((error) =>
        SystemBackupFailed.make({ detail: detailOf(error), cause: error }),
      ),
    );
    return Arr.map(copies, BackupManifests.wireOf);
  });

  /** Goes through each right the uploads need, on an object of its own. */
  const test = Effect.fn("OffsiteBackups.test")(function* (principal: Principal) {
    yield* authorizer.authorize(principal, "node.settings.update", {});
    const destination = yield* configured;
    const nonce = yield* Random.nextIntBetween(0, Number.MAX_SAFE_INTEGER);
    const key = `test-${nonce.toString(36)}`;
    const body = new TextEncoder().encode("alloco off-site backup test");
    const outcome = yield* Effect.gen(function* () {
      const written = yield* store.put(destination, key, body);
      yield* Effect.gen(function* () {
        yield* store.verify(destination, key, written);
        yield* Bounded.drain(store.get(destination, key));
        yield* store.list(destination);
      }).pipe(Effect.onError(() => Effect.ignore(store.remove(destination, key))));
      yield* store.remove(destination, key);
    }).pipe(Effect.timeoutOption(TEST_TIMEOUT), Effect.result);
    let result: Wire.OffsiteTest = { ok: true, detail: null };
    if (outcome._tag === "Failure") result = { ok: false, detail: detailOf(outcome.failure) };
    else if (Option.isNone(outcome.success)) {
      const waited = Duration.format(TEST_TIMEOUT);
      result = { ok: false, detail: `The bucket did not answer within ${waited}.` };
    }
    if (result.ok) yield* wake;
    return result;
  });

  return { syncOnce, wake, schedule, status, list, test };
});
