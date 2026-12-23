/**
 * Creates, verifies, lists, and prunes online `alloco.db` backups.
 * Manifests live alongside backup copies in the backup store rather than inside `alloco.db`.
 * Secrets remain encrypted by the key ring, which backups never include.
 */
import { FileMode, Ids, type System } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Authorizer, type ReadFailure, type RunFailure } from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { appendNodeHistory } from "#access/Users.ts";
import { BackupStore } from "#backup-store/BackupStore.ts";
import type { Destination } from "#backup-store/Destination.ts";
import * as Background from "#fibers/Background.ts";
import * as Loops from "#fibers/Loops.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import { Logger } from "#observability/Logger.ts";
import { DiskRoom } from "#storage/DiskRoom.ts";
import { Conflict, type StoreFailure, NotFound } from "#store/Errors.ts";
import * as Preflight from "#store/Preflight.ts";
import { WriteDb } from "#store/WriteDb.ts";

import {
  decode as decodeManifest,
  encode as encodeManifest,
  isManifestKey,
  type Manifest,
  newestFirst,
  SUFFIX as MANIFEST,
  wireOf,
} from "./BackupManifests.ts";
import { SystemBackupFailed } from "./Errors.ts";

type Failure = SystemBackupFailed | StoreFailure;

interface Shape {
  /** Lists restorable system backups, newest first. */
  readonly list: (
    principal: Principal,
  ) => Effect.Effect<
    ReadonlyArray<System.SystemBackup>,
    ReadFailure<Forbidden | NotFound> | Failure
  >;
  readonly latest: Effect.Effect<Option.Option<System.SystemBackup>, Failure>;
  readonly get: (id: Ids.SystemBackupId) => Effect.Effect<System.SystemBackup, NotFound | Failure>;
  /** Creates a manual backup retained until explicitly deleted. */
  readonly create: (
    principal: Principal,
  ) => Effect.Effect<System.SystemBackup, RunFailure | Failure | Conflict>;
  readonly remove: (
    principal: Principal,
    id: Ids.SystemBackupId,
  ) => Effect.Effect<void, RunFailure | NotFound | Failure>;
  /** Takes a scheduled backup and prunes older scheduled backups beyond `keepScheduled`. */
  readonly runScheduled: Effect.Effect<System.SystemBackup, Failure | Conflict>;
  /**
   * Forks the backup scheduler for the scope, running whenever the newest scheduled backup is
   * older than `every` (or immediately if none exists) and retrying failures after `retryAfter`.
   */
  readonly schedule: Effect.Effect<void, never, Scope.Scope>;
}

export class SystemBackups extends Context.Service<SystemBackups, Shape>()(
  "alloco/system/SystemBackups",
) {}

export interface Options {
  /** Destination directory created with mode `0700`; defaults to `system-backups` beside the database. */
  readonly dir?: string | undefined;
  /** Read at each prune: the node settings change it while the node runs. */
  readonly keepScheduled?: number | Effect.Effect<number> | undefined;
  readonly every?: Duration.Duration | undefined;
  readonly retryAfter?: Duration.Duration | undefined;
  /**
   * True while an update or restart has not settled: a rollback restores the store, not the
   * backups a scheduled pass pruned meanwhile, the last one from before it among them.
   */
  readonly held?: Effect.Effect<boolean> | undefined;
}

const DEFAULT_KEEP_SCHEDULED = 7;
const DEFAULT_EVERY = Duration.days(1);
const DEFAULT_RETRY = Duration.hours(1);
/** How soon a held scheduled backup looks again whether the update settled. */
const HELD_RECHECK = Duration.minutes(1);
const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
/**
 * Wraps a backup failure with an operator-safe `detail` and keeps the raw error as `cause` for
 * server logs. Host filesystem and store errors stay in the log so raw host paths do not leak in
 * API responses.
 */
const failed = (error: { readonly _tag: string }) =>
  SystemBackupFailed.make({
    detail: "The system backup could not be completed. Check the node logs for details.",
    cause: error,
  });

const make = Effect.fn("SystemBackups.make")(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writeDb = yield* WriteDb;
  const store = yield* BackupStore;
  const room = yield* DiskRoom;
  const authorizer = yield* Authorizer;
  const logger = yield* Logger;
  const keepScheduled = options.keepScheduled ?? DEFAULT_KEEP_SCHEDULED;
  const keeping = Effect.map(
    typeof keepScheduled === "number" ? Effect.succeed(keepScheduled) : keepScheduled,
    (count) => Math.max(1, count),
  );
  const every = options.every ?? DEFAULT_EVERY;
  const retryAfter = options.retryAfter ?? DEFAULT_RETRY;
  const scratchDir = path.dirname(writeDb.filename);
  const destination: Destination = {
    kind: "local",
    root: path.resolve(options.dir ?? path.join(scratchDir, "system-backups")),
  };
  // Serialize backups so manual runs and scheduled pruning never race.
  const taking = yield* LockOrder.mutex(LockOrder.Locks.systemBackup);

  const ready = fs
    .makeDirectory(destination.root, { recursive: true, mode: PRIVATE_DIRECTORY })
    .pipe(Effect.mapError(failed));

  /**
   * Reads without the backup lock, so a list never waits behind a backup: a manifest pruned or
   * deleted since the listing named it is as if never listed.
   */
  const readManifest = Effect.fn("SystemBackups.readManifest")(
    function* (key: string) {
      const bytes = yield* Stream.mkUint8Array(store.get(destination, key));
      const manifest = yield* decodeManifest(new TextDecoder().decode(bytes));
      return Option.some(manifest);
    },
    Effect.catchTags({ BackupNotFound: () => Effect.succeedNone }),
    Effect.mapError(failed),
  );

  const manifests = Effect.gen(function* () {
    const exists = yield* fs.exists(destination.root).pipe(Effect.mapError(failed));
    if (!exists) {
      const empty: ReadonlyArray<Manifest> = [];
      return empty;
    }
    const objects = yield* store.list(destination).pipe(Effect.mapError(failed));
    const present = new Set(Arr.map(objects, (object) => object.key));
    const keys = Arr.filter([...present], isManifestKey);
    const read = yield* Effect.forEach(keys, readManifest, { concurrency: 4 });
    const found = Arr.getSomes(read);
    // Omit manifests whose backing archive is missing so callers only see restorable backups.
    const whole = Arr.filter(found, (manifest) => present.has(manifest.object));
    const orphaned = Arr.filter(found, (manifest) => !present.has(manifest.object));
    if (orphaned.length > 0) {
      yield* Effect.logWarning("system backup manifests name copies that are gone").pipe(
        Effect.annotateLogs({ backupIds: Arr.map(orphaned, (manifest) => manifest.id).join(", ") }),
      );
    }
    return Arr.sort(whole, newestFirst);
  });

  const find = (id: Ids.SystemBackupId) =>
    Effect.map(manifests, (all) => Arr.findFirst(all, (manifest) => manifest.id === id));

  /**
   * Runs SQLite's full integrity check on the scratch copy and records the result on `writeDb`.
   * Rejecting a corrupt copy prevents writing a manifest so retention never prunes a sound backup.
   */
  const verify = Effect.fn("SystemBackups.verify")(function* (
    id: Ids.SystemBackupId,
    copy: string,
  ) {
    const { problems } = yield* Preflight.vet({ file: copy, depth: "full" }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const checkedAt = yield* Clock.currentTimeMillis;
    if (problems.length === 0) {
      yield* writeDb.recordIntegrity({
        sound: true,
        detail: `SQLite's full integrity check passed on backup ${id}`,
        depth: "full",
        checkedAt,
      });
      return;
    }
    const detail = Arr.map(problems, (problem) => problem.what).join("; ");
    yield* writeDb.recordIntegrity({
      sound: false,
      detail: `backup ${id} copied it, and the copy failed: ${detail}`,
      depth: "full",
      checkedAt,
    });
    return yield* SystemBackupFailed.make({
      detail: `backup ${id} was not kept: ${detail}. The live database is damaged; older backups are kept`,
    });
  });

  const take = Effect.fn("SystemBackups.take")(function* (kind: System.SystemBackupKind) {
    yield* ready;
    const id = yield* Ids.random("sbk");
    const createdAt = yield* Clock.currentTimeMillis;
    const scratch = path.join(scratchDir, `.system-backup-${id}.db`);
    const object = `${id}.db`;
    // Account for both the scratch copy beside the database and the final copy in the destination.
    const live = yield* Effect.forEach(
      ["", "-wal"],
      (suffix) =>
        fs.stat(`${writeDb.filename}${suffix}`).pipe(
          Effect.map((info) => Number(info.size)),
          Effect.orElseSucceed(() => 0),
        ),
      { concurrency: 1 },
    );
    const bytes = live.reduce((sum, size) => sum + size, 0);
    yield* room
      .admit("this system backup", [
        { path: scratchDir, bytes },
        { path: destination.root, bytes },
      ])
      .pipe(
        Effect.catchTags({
          // Refused like every other write the disk has no room for.
          NoDiskRoom: (refusal) =>
            Conflict.make({ code: "node_disk_full", detail: refusal.message }),
          HostFsError: (error) => Effect.fail(failed(error)),
        }),
      );
    const written = yield* Effect.acquireUseRelease(
      writeDb.backup(scratch),
      () =>
        verify(id, scratch).pipe(
          Effect.andThen(
            store.put(destination, object, fs.stream(scratch).pipe(Stream.mapError(failed))),
          ),
          Effect.mapError((error) => (error._tag === "SystemBackupFailed" ? error : failed(error))),
        ),
      // Opening the scratch copy for verification can leave SQLite WAL/SHM sidecars behind.
      () =>
        Effect.forEach(
          ["", ...Preflight.SIDECARS],
          (suffix) => Effect.ignore(fs.remove(`${scratch}${suffix}`, { force: true })),
          { concurrency: 1, discard: true },
        ),
    );
    const manifest: Manifest = {
      id,
      kind,
      createdAt,
      sizeBytes: written.bytes,
      sha256: written.sha256,
      object,
    };
    const text = yield* encodeManifest(manifest).pipe(
      Effect.onError(() => Effect.ignore(store.remove(destination, object))),
      Effect.mapError(failed),
    );
    yield* store.put(destination, `${id}${MANIFEST}`, new TextEncoder().encode(text)).pipe(
      Effect.onError(() => Effect.ignore(store.remove(destination, object))),
      Effect.mapError(failed),
    );
    yield* logger.emit("system.backup", { backupId: id, kind, sizeBytes: written.bytes });
    return manifest;
  }, Effect.scoped);

  // Delete payload before manifest so a failed removal leaves the manifest visible for retry or pruning.
  const drop = (manifest: Manifest) =>
    Effect.andThen(
      store.remove(destination, manifest.object),
      store.remove(destination, `${manifest.id}${MANIFEST}`),
    ).pipe(Effect.mapError(failed));

  const prune = Effect.gen(function* () {
    const all = yield* manifests;
    const scheduled = Arr.filter(all, (manifest) => manifest.kind === "scheduled");
    const keep = yield* keeping;
    yield* Effect.forEach(Arr.drop(scheduled, keep), drop, { concurrency: 1, discard: true });
  });

  const list: Shape["list"] = (principal) =>
    authorizer
      .read(principal, (viewer) => viewer.require("system.read", {}))
      .pipe(Effect.andThen(manifests), Effect.map(Arr.map(wireOf)));

  const latest: Shape["latest"] = Effect.map(manifests, (all) => Option.map(Arr.head(all), wireOf));

  const get: Shape["get"] = (id) =>
    Effect.flatMap(find(id), (found) =>
      Option.match(found, {
        onNone: () => Effect.fail(NotFound.make({ resource: id })),
        onSome: (manifest) => Effect.succeed(wireOf(manifest)),
      }),
    );

  const create: Shape["create"] = Effect.fn("SystemBackups.create")(function* (principal) {
    return yield* taking.withPermit(
      Effect.gen(function* () {
        const proof = yield* authorizer.authorize(principal, "systemBackup.create", {});
        // The scheduled loop logs its own failures; a person's would only reach their answer.
        const manifest = yield* take("manual").pipe(
          Effect.tapError((error) =>
            logger.emit(
              "system.backup.failed",
              {
                kind: "manual",
                reason: error._tag,
                detail: error.message,
                cause:
                  error._tag === "SystemBackupFailed" && error.cause instanceof Error
                    ? error.cause.message
                    : null,
              },
              "warn",
            ),
          ),
        );
        return yield* authorizer.record(
          proof,
          Effect.fn("SystemBackups.recordCreate")(function* (proof) {
            const appended = yield* appendNodeHistory({
              actor: proof.actor,
              verb: "system.backup.created",
              detail: { backupId: manifest.id },
              at: yield* Clock.currentTimeMillis,
            });
            return { result: wireOf(manifest), events: [appended] };
          }),
        );
      }),
    );
  });

  const remove: Shape["remove"] = Effect.fn("SystemBackups.remove")(function* (principal, id) {
    // Check authorization before lookup to avoid revealing whether a backup ID exists.
    yield* authorizer.read(principal, (viewer) =>
      viewer.require("systemBackup.delete", { resource: id }),
    );
    yield* taking.withPermit(
      Effect.gen(function* () {
        const found = yield* find(id);
        if (Option.isNone(found)) return yield* NotFound.make({ resource: id });
        const proof = yield* authorizer.authorize(principal, "systemBackup.delete", {
          resource: id,
        });
        yield* drop(found.value);
        yield* authorizer.record(
          proof,
          Effect.fn("SystemBackups.recordRemove")(function* (proof) {
            const appended = yield* appendNodeHistory({
              actor: proof.actor,
              verb: "system.backup.deleted",
              detail: { backupId: proof.targets.resource },
              at: yield* Clock.currentTimeMillis,
            });
            return { result: undefined, events: [appended] };
          }),
        );
      }),
    );
  });

  const runScheduled: Shape["runScheduled"] = taking
    .withPermit(Effect.tap(take("scheduled"), () => prune))
    .pipe(Effect.map(wireOf));

  const waitForNext = Effect.gen(function* () {
    const all = yield* manifests;
    const newest = Arr.findFirst(all, (manifest) => manifest.kind === "scheduled");
    const now = yield* Clock.currentTimeMillis;
    const due = Option.match(newest, {
      onNone: () => now,
      onSome: (manifest) => manifest.createdAt + Duration.toMillis(every),
    });
    if (due > now) yield* Effect.sleep(Duration.millis(due - now));
  });

  const scheduled = Effect.gen(function* () {
    if (options.held !== undefined && (yield* options.held)) {
      yield* Effect.logInfo("scheduled system backup held: an update is still settling");
      return yield* Effect.sleep(HELD_RECHECK);
    }
    yield* runScheduled;
  });

  const schedule: Shape["schedule"] = waitForNext.pipe(
    Effect.andThen(scheduled),
    Effect.catchCause((cause) =>
      Effect.andThen(Effect.logError("system backup failed", cause), Effect.sleep(retryAfter)),
    ),
    Loops.forever,
    Background.forkScoped,
    Effect.asVoid,
  );

  return SystemBackups.of({ list, latest, get, create, remove, runScheduled, schedule });
});

export const layer = (options: Options = {}) => Layer.effect(SystemBackups, make(options));
