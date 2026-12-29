import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { Body, Destination, Written } from "./BackupDestination.ts";
import * as LocalStore from "./LocalStore.ts";
import * as S3Store from "./S3Store.ts";

const make = Effect.gen(function* () {
  const local = yield* LocalStore.make;
  const s3 = yield* S3Store.make;
  const outsideTx = TxScope.assertOutsideWriteTx("BackupStore");
  return {
    /** Writes `body` whole under `key`, or nothing: not if it fails, nor if its SHA-256 is another. */
    put: Effect.fnUntraced(function* <E = never>(
      to: Destination,
      key: string,
      body: Body<E>,
      expectedSha256?: string,
    ) {
      yield* outsideTx;
      return to.kind === "local"
        ? yield* local.put(to, key, body, expectedSha256)
        : yield* s3.put(to, key, body, expectedSha256);
    }),
    get: (from: Destination, key: string) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* outsideTx;
          return from.kind === "local" ? local.get(from, key) : s3.get(from, key);
        }),
      ),
    head: Effect.fnUntraced(function* (from: Destination, key: string) {
      yield* outsideTx;
      return from.kind === "local" ? yield* local.head(from, key) : yield* s3.head(from, key);
    }),
    /** Also removes what a put of `key` cut short left. Succeeds if there is nothing. */
    remove: Effect.fnUntraced(function* (from: Destination, key: string) {
      yield* outsideTx;
      yield* from.kind === "local" ? local.remove(from, key) : s3.remove(from, key);
    }),
    list: Effect.fnUntraced(function* (from: Destination, prefix?: string) {
      yield* outsideTx;
      return from.kind === "local" ? yield* local.list(from, prefix) : yield* s3.list(from, prefix);
    }),
    /**
     * Aborts uploads left in a bucket long ago whose key `owns`, and returns their keys. A local put
     * leaves at most one file per key, which the next put or removal of it clears.
     */
    sweepUploads: Effect.fnUntraced(function* (at: Destination, owns: (key: string) => boolean) {
      yield* outsideTx;
      return at.kind === "local" ? [] : yield* s3.sweepUploads(at, owns);
    }),
    /** Checks that the destination keeps what `put` wrote. A local archive is read back whole. */
    verify: Effect.fnUntraced(function* (on: Destination, key: string, written: Written) {
      yield* outsideTx;
      yield* on.kind === "local" ? local.verify(on, key, written) : s3.verify(on, key, written);
    }),
  };
});

export class BackupStore extends Context.Service<BackupStore>()("alloco/backups/BackupStore", {
  make,
}) {}

export const layer = Layer.effect(BackupStore, make).pipe(Layer.provide(BunFileSystem.layer));
