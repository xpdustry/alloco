/** Reads the `alloco.db` copies in a bucket, for the node's uploads and `alloco recover fetch-db`. */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import type { Destination } from "#backups/store/BackupDestination.ts";
import { BackupStore } from "#backups/store/BackupStore.ts";

import {
  decode as decodeManifest,
  isBackupId,
  isManifestKey,
  type Manifest,
  newestFirst,
  SUFFIX as MANIFEST,
} from "./BackupManifests.ts";

const DATABASE = ".db";
const MAX_MANIFEST_BYTES = 64 * 1024;

export const databaseKey = (id: string) => `${id}${DATABASE}`;
export const manifestKey = (id: string) => `${id}${MANIFEST}`;

const isDatabaseKey = (key: string) =>
  key.endsWith(DATABASE) && isBackupId(key.slice(0, -DATABASE.length));

export const isCopyKey = (key: string) => isDatabaseKey(key) || isManifestKey(key);

/** `undefined` for a manifest that is gone, unreadable, or about another object than its own. */
const readManifest = Effect.fnUntraced(function* (destination: Destination, key: string) {
  const store = yield* BackupStore;
  const bytes = yield* Stream.mkUint8Array(store.get(destination, key)).pipe(
    Effect.asSome,
    Effect.catchTags({ BackupNotFound: () => Effect.succeedNone }),
  );
  if (Option.isNone(bytes)) return Option.none<Manifest>();
  const manifest = yield* Effect.option(decodeManifest(new TextDecoder().decode(bytes.value)));
  return Option.filter(
    manifest,
    ({ id, object }) => manifestKey(id) === key && object === databaseKey(id),
  );
});

/**
 * Complete copies newest first, and `strays`: halves an interrupted upload or removal left. A
 * manifest is uploaded last, so a copy without one never counts.
 */
export const read = Effect.fn("OffsiteCopies.read")(function* (destination: Destination) {
  const store = yield* BackupStore;
  const objects = yield* store.list(destination);
  const present = new Map(Arr.map(objects, ({ key, bytes }) => [key, bytes] as const));
  const paired = Arr.filterMap(objects, ({ key, bytes }) =>
    isManifestKey(key) &&
    bytes <= MAX_MANIFEST_BYTES &&
    present.has(databaseKey(key.slice(0, -MANIFEST.length)))
      ? Result.succeed(key)
      : Result.failVoid,
  );
  const found = yield* Effect.forEach(paired, (key) => readManifest(destination, key), {
    concurrency: 4,
  });
  const complete = Arr.filter(
    Arr.getSomes(found),
    ({ object, sizeBytes }) => present.get(object) === sizeBytes,
  );
  const strays = Arr.filter([...present.keys()], (key) =>
    isDatabaseKey(key)
      ? !present.has(manifestKey(key.slice(0, -DATABASE.length)))
      : isManifestKey(key) && !present.has(databaseKey(key.slice(0, -MANIFEST.length))),
  );
  return { copies: Arr.sort(complete, newestFirst), strays: Arr.sort(strays, Order.String) };
});
