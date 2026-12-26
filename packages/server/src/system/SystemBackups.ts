/**
 * Creates, verifies, lists, and prunes online `alloco.db` backups.
 * Manifests live alongside backup copies in the backup store rather than inside `alloco.db`.
 * Secrets remain encrypted by the key ring, which backups never include.
 */
import { type Access, FileMode, Ids, type System } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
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

import type { Forbidden } from "#access/AccessErrors.ts";
import { Authorizer, type ReadFailure, type RunFailure } from "#access/Authorizer.ts";
import { appendNodeHistory } from "#access/PeopleService.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import type { Destination } from "#backups/store/BackupDestination.ts";
import { DiskRoom } from "#storage/DiskRoom.ts";
import type { CommitFailure } from "#store/Commit.ts";
import * as Preflight from "#store/Preflight.ts";
import { Conflict, type StoreFailure, NotFound } from "#store/StoreErrors.ts";
import { WriteDb } from "#store/WriteDb.ts";

import {
  encode as encodeManifest,
  isManifestKey,
  type Manifest,
  newestFirst,
  SUFFIX as MANIFEST,
  wireOf,
} from "./BackupManifests.ts";
import * as OffsiteBackups from "./OffsiteBackups.ts";
import { failed, openStore, type Reader, type Writer } from "./SystemBackupStore.ts";
import { SystemBackupFailed } from "./SystemErrors.ts";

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
  readonly offsite: {
    /** What the last pass found in the bucket. */
    readonly status: (
      principal: Principal,
    ) => Effect.Effect<System.OffsiteBackups, ReadFailure<Forbidden | NotFound>>;
    /** Lists the copies in the bucket now, newest first. */
    readonly list: (
      principal: Principal,
    ) => Effect.Effect<
      ReadonlyArray<System.SystemBackup>,
      ReadFailure<Forbidden | NotFound> | SystemBackupFailed | Conflict
    >;
    readonly test: (
      principal: Principal,
    ) => Effect.Effect<System.OffsiteTest, RunFailure | Conflict>;
    /** Uploads what the bucket lacks and prunes it. Failures are recorded for Node Health. */
    readonly syncOnce: Effect.Effect<void, StoreFailure | CommitFailure>;
    /** Has the scheduler run a pass now, as after a settings change. */
    readonly wake: Effect.Effect<void>;
  };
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

const make = Effect.fn("SystemBackups.make")(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writeDb = yield* WriteDb;
  const room = yield* DiskRoom;
  const authorizer = yield* Authorizer;
  const logger = yield* Logger;
  const keepScheduled = options.keepScheduled ?? DEFAULT_KEEP_SCHEDULED;
  const keeping = Effect.map(
    typeof keepScheduled === "number" ? Effect.succeed(keepScheduled) : keepScheduled,
    (count) => Math.max(1, count),
  );
  const held = options.held ?? Effect.succeed(false);
  const every = options.every ?? DEFAULT_EVERY;
  const retryAfter = options.retryAfter ?? DEFAULT_RETRY;
  const scratchDir = path.dirname(writeDb.filename);
  const destination: Destination = {
    kind: "local",
    root: path.resolve(options.dir ?? path.join(scratchDir, "system-backups")),
  };
  const store = yield* openStore(destination);

  const ready = fs
    .makeDirectory(destination.root, { recursive: true, mode: PRIVATE_DIRECTORY })
    .pipe(Effect.mapError(failed));

  const scan = Effect.fnUntraced(function* <R>(readManifest: Reader<R>) {
    const exists = yield* fs.exists(destination.root).pipe(Effect.mapError(failed));
    if (!exists) {
      const empty: ReadonlyArray<Manifest> = [];
      return empty;
    }
    const objects = yield* store.list.pipe(Effect.mapError(failed));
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

  const stable =
    <S>(writer: Writer<S>) =>
    (key: string) =>
      Effect.asSome(writer.readManifest(key));
  const manifests = scan(store.readManifest);
  const find = <R>(id: Ids.SystemBackupId, read: Reader<R>) =>
    Effect.map(scan(read), (all) => Arr.findFirst(all, (manifest) => manifest.id === id));

  const offsite = yield* OffsiteBackups.make({
    local: destination,
    manifests,
    keeping,
    held,
  });

  const verify = Effect.fn("SystemBackups.verify")(function* (
    id: Ids.SystemBackupId,
    file: string,
  ) {
    const { problems } = yield* Preflight.vet({ file, depth: "full" }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const checkedAt = yield* Clock.currentTimeMillis;
    if (problems.length === 0) {
      yield* writeDb.recordIntegrity({
        sound: true,
        detail: `SQLite's full integrity check passed during backup ${id}`,
        depth: "full",
        checkedAt,
      });
      return;
    }
    const detail = Arr.map(problems, (problem) => problem.what).join("; ");
    const unreadable = problems.find((problem) => problem.code === "database-unreadable");
    if (unreadable !== undefined) {
      return yield* SystemBackupFailed.make({
        detail: `backup ${id} was not kept: ${unreadable.what}. ${unreadable.fix}`,
      });
    }
    yield* writeDb.recordIntegrity({
      sound: false,
      detail: `Backup ${id} failed the integrity check. ${detail}`,
      depth: "full",
      checkedAt,
    });
    return yield* SystemBackupFailed.make({
      detail: `backup ${id} was not kept: ${detail}. The live database is damaged. Older backups are kept.`,
    });
  });

  const take = Effect.fn("SystemBackups.take")(function* <S>(
    writer: Writer<S>,
    kind: System.SystemBackupKind,
  ) {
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
      writeDb
        .backup(scratch)
        .pipe(Effect.tapErrorTag("StoreError", () => verify(id, writeDb.filename))),
      () =>
        verify(id, scratch).pipe(
          Effect.mapError((error) => (error._tag === "SystemBackupFailed" ? error : failed(error))),
          Effect.andThen(writer.put(object, fs.stream(scratch).pipe(Stream.mapError(failed)))),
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
      Effect.onError(() => Effect.ignore(writer.remove(object))),
      Effect.mapError(failed),
    );
    yield* writer
      .put(`${id}${MANIFEST}`, new TextEncoder().encode(text))
      .pipe(Effect.onError(() => Effect.ignore(writer.remove(object))));
    yield* logger.emit("system.backup", { backupId: id, kind, sizeBytes: written.bytes });
    yield* offsite.wake;
    return manifest;
  }, Effect.scoped);

  // Delete payload before manifest so a failed removal leaves the manifest visible for retry or pruning.
  const drop = <S>(writer: Writer<S>, manifest: Manifest) =>
    Effect.andThen(writer.remove(manifest.object), writer.remove(`${manifest.id}${MANIFEST}`));

  const prune = Effect.fnUntraced(function* <S>(writer: Writer<S>) {
    const all = yield* scan(stable(writer));
    const scheduled = Arr.filter(all, (manifest) => manifest.kind === "scheduled");
    const keep = yield* keeping;
    yield* Effect.forEach(Arr.drop(scheduled, keep), (manifest) => drop(writer, manifest), {
      concurrency: 1,
      discard: true,
    });
  });

  const list: Shape["list"] = (principal) =>
    authorizer
      .read(principal, (viewer) => viewer.require("system.read", {}))
      .pipe(Effect.andThen(manifests), Effect.map(Arr.map(wireOf)));

  const latest: Shape["latest"] = Effect.map(manifests, (all) => Option.map(Arr.head(all), wireOf));

  const create: Shape["create"] = Effect.fn("SystemBackups.create")(function* (principal) {
    return yield* store.withLock((writer) =>
      Effect.gen(function* () {
        const proof = yield* authorizer.authorize(principal, "systemBackup.create", {});
        // The scheduled loop logs its own failures; a person's would only reach their answer.
        const manifest = yield* take(writer, "manual").pipe(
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
    yield* store.withLock((writer) =>
      Effect.gen(function* () {
        const found = yield* find(id, stable(writer));
        if (Option.isNone(found)) return yield* NotFound.make({ resource: id });
        const proof = yield* authorizer.authorize(principal, "systemBackup.delete", {
          resource: id,
        });
        yield* drop(writer, found.value);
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

  const runScheduled: Shape["runScheduled"] = store
    .withLock((writer) => Effect.tap(take(writer, "scheduled"), () => prune(writer)))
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
    if (yield* held) {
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
    Effect.andThen(offsite.schedule),
  );

  const READ: Access.Action = "system.read";
  const offsiteShape: Shape["offsite"] = {
    status: (principal) =>
      authorizer
        .read(principal, (viewer) => Effect.andThen(viewer.require(READ, {}), offsite.status))
        .pipe(Effect.map(({ value }) => value)),
    list: (principal) =>
      authorizer
        .read(principal, (viewer) => viewer.require(READ, {}))
        .pipe(Effect.andThen(offsite.list)),
    test: (principal) =>
      authorizer
        .authorize(principal, "node.settings.update", {})
        .pipe(Effect.andThen(offsite.test)),
    syncOnce: offsite.syncOnce,
    wake: offsite.wake,
  };

  return SystemBackups.of({
    list,
    latest,
    create,
    remove,
    runScheduled,
    schedule,
    offsite: offsiteShape,
  });
});

export const layer = (options: Options = {}) => Layer.effect(SystemBackups, make(options));
