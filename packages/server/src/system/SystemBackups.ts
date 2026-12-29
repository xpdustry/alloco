/** Takes, verifies, lists and prunes copies of `alloco.db`. The key that opens their secrets is never in one. */
import { Ids, type System } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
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

import { Authorizer } from "#access/Authorizer.ts";
import { appendNodeHistory } from "#access/People.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { DiskRoom, refusedFor } from "#storage/DiskRoom.ts";
import * as Preflight from "#store/Preflight.ts";
import { NotFound } from "#store/StoreErrors.ts";
import { WriteDb } from "#store/WriteDb.ts";

import * as BackupManifests from "./BackupManifests.ts";
import { NodeSettings } from "./NodeSettings.ts";
import * as OffsiteBackups from "./OffsiteBackups.ts";
import * as SystemBackupStore from "./SystemBackupStore.ts";
import { SystemBackupFailed } from "./SystemErrors.ts";

export interface Options {
  /** Created with mode `0700`; defaults to `system-backups` beside the database. */
  readonly dir?: string | undefined;
  /**
   * True while an update or restart has not settled: a rollback restores the store, not the
   * backups a scheduled pass pruned meanwhile, the last one from before it among them.
   */
  readonly held?: Effect.Effect<boolean> | undefined;
}

const EVERY = Duration.days(1);
const RETRY = Duration.hours(1);
const HELD_RECHECK = Duration.minutes(1);

export class SystemBackups extends Context.Service<SystemBackups>()("alloco/system/SystemBackups", {
  make: Effect.fn("SystemBackups.make")(function* (options: Options) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const files = yield* Spans.services<FileSystem.FileSystem | Path.Path>();
    const writeDb = yield* WriteDb;
    const room = yield* DiskRoom;
    const authorizer = yield* Authorizer;
    const logger = yield* Logger;
    const settings = yield* NodeSettings;
    const taking = yield* Lease.mutex(LockOrder.Locks.systemBackup);
    const held = options.held ?? Effect.succeed(false);
    const scratchDir = path.dirname(writeDb.filename);
    const root = path.resolve(options.dir ?? path.join(scratchDir, "system-backups"));
    const { destination, manifests, keep, drop } = yield* SystemBackupStore.open(root);
    const offsite = yield* OffsiteBackups.make({ local: destination, manifests, held });

    /** Node Health shows what the check of the newest copy found. */
    const verify = Effect.fn("SystemBackups.verify")(function* (file: string) {
      const { problems } = yield* Preflight.vet({ file, depth: "full" }).pipe(
        Effect.provideContext(files),
      );
      const unreadable = problems.find(({ code }) => code === "database-unreadable");
      if (unreadable !== undefined) {
        return yield* SystemBackupFailed.make({
          detail: `The backup was not kept: ${unreadable.what}. ${unreadable.fix}`,
        });
      }
      const detail = Arr.map(problems, ({ what }) => what).join("; ");
      const sound = problems.length === 0;
      yield* writeDb.recordIntegrity({
        sound,
        detail: sound
          ? "SQLite's full integrity check passed during the last system backup"
          : `A system backup failed the integrity check. ${detail}`,
        depth: "full",
        checkedAt: yield* Clock.currentTimeMillis,
      });
      if (!sound) {
        return yield* SystemBackupFailed.make({
          detail: `The backup was not kept: ${detail}. The live database is damaged. Older backups are kept.`,
        });
      }
    });

    /** For the scratch copy beside the database, and the one that is kept. */
    const claimRoom = Effect.gen(function* () {
      const sizes = yield* Effect.forEach(
        ["", "-wal"],
        (suffix) =>
          fs.stat(`${writeDb.filename}${suffix}`).pipe(
            Effect.map(({ size }) => Number(size)),
            Effect.orElseSucceed(() => 0),
          ),
        { concurrency: 1 },
      );
      const bytes = sizes.reduce((sum, size) => sum + size, 0);
      yield* room.admit("this system backup", [
        { path: scratchDir, bytes },
        { path: root, bytes },
      ]);
    }).pipe(
      Effect.catchTags({
        HostFsError: (error) => SystemBackupStore.failed(error),
      }),
    );

    const take = Effect.fn("SystemBackups.take")(
      function* (kind: System.SystemBackupKind) {
        const id = yield* Ids.random("sbk");
        const scratch = path.join(scratchDir, `.system-backup-${id}.db`);
        yield* claimRoom;
        const manifest = yield* Effect.acquireUseRelease(
          writeDb
            .backup(scratch)
            .pipe(Effect.tapErrorTag("StoreError", () => verify(writeDb.filename))),
          () => Effect.andThen(verify(scratch), keep(id, kind, scratch)),
          // Opening the copy to verify it can leave SQLite's own files beside it.
          () =>
            Effect.forEach(
              ["", ...Preflight.SIDECARS],
              (suffix) => Effect.ignore(fs.remove(`${scratch}${suffix}`, { force: true })),
              { concurrency: 1, discard: true },
            ),
        );
        const { sizeBytes } = manifest;
        yield* logger.emit("system.backup", { backupId: id, kind, sizeBytes });
        yield* offsite.wake;
        return manifest;
      },
      Effect.scoped,
      Effect.catchIf(
        (error) => error._tag !== "SystemBackupFailed" && error._tag !== "NoDiskRoom",
        (error) => SystemBackupStore.failed(error),
      ),
    );

    const latest = Effect.map(manifests, (all) =>
      Option.map(Arr.head(all), BackupManifests.wireOf),
    );

    /** Lists the backups that can be restored, newest first. */
    const list = (principal: Principal) =>
      authorizer
        .read(principal, (viewer) => viewer.require("system.read", {}))
        .pipe(Effect.andThen(manifests), Effect.map(Arr.map(BackupManifests.wireOf)));

    const recordChange = (
      proof: Parameters<typeof authorizer.record>[0],
      verb: "system.backup.created" | "system.backup.deleted",
      backupId: Ids.SystemBackupId,
    ) =>
      authorizer.record(
        proof,
        Effect.fn("SystemBackups.recordChange")(function* ({ actor }) {
          const at = yield* Clock.currentTimeMillis;
          const event = yield* appendNodeHistory({ actor, verb, detail: { backupId }, at });
          return { result: undefined, events: [event] };
        }),
      );

    /** Kept until someone deletes it. */
    const create = Effect.fn("SystemBackups.create")((principal: Principal) =>
      taking.use(
        Effect.gen(function* () {
          const proof = yield* authorizer.authorize(principal, "systemBackup.create", {});
          const manifest = yield* take("manual").pipe(
            Effect.tapError((error) =>
              logger.emit(
                "system.backup.failed",
                { kind: "manual", reason: error._tag, detail: error.message },
                "warn",
              ),
            ),
            Effect.catchTags({ NoDiskRoom: refusedFor(authorizer, principal) }),
          );
          yield* recordChange(proof, "system.backup.created", manifest.id);
          return BackupManifests.wireOf(manifest);
        }),
      ),
    );

    const remove = Effect.fn("SystemBackups.remove")(
      (principal: Principal, id: Ids.SystemBackupId) =>
        taking.use(
          Effect.gen(function* () {
            const proof = yield* authorizer.authorize(principal, "systemBackup.delete", {
              resource: id,
            });
            const found = (yield* manifests).find((manifest) => manifest.id === id);
            if (found === undefined) return yield* NotFound.make({ resource: id });
            yield* drop(found);
            yield* recordChange(proof, "system.backup.deleted", id);
          }),
        ),
    );

    const scheduledOnly = Effect.map(manifests, (all) =>
      Arr.filter(all, ({ kind }) => kind === "scheduled"),
    );

    /** Takes a scheduled backup, then removes the scheduled ones past the count the node keeps. */
    const runScheduled = taking.use(
      Effect.gen(function* () {
        const manifest = yield* take("scheduled");
        const all = yield* scheduledOnly;
        const count = yield* settings.keepSystemBackups;
        yield* Effect.forEach(Arr.drop(all, count), drop, { concurrency: 1, discard: true });
        return BackupManifests.wireOf(manifest);
      }),
    );

    /** One a day, counted from the newest scheduled backup, and the off-site passes. */
    const schedule = Effect.gen(function* () {
      const [newest] = yield* scheduledOnly;
      const now = yield* Clock.currentTimeMillis;
      const due = newest === undefined ? now : newest.createdAt + Duration.toMillis(EVERY);
      if (due > now) yield* Effect.sleep(Duration.millis(due - now));
      if (yield* held) return yield* Effect.sleep(HELD_RECHECK);
      yield* runScheduled;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.andThen(Effect.logError("system backup failed", cause), Effect.sleep(RETRY)),
      ),
      Loops.forever,
      Background.forkScoped,
      Effect.andThen(offsite.schedule),
    );

    return { list, latest, create, remove, runScheduled, schedule, offsite };
  }),
}) {}

export const layer = (options: Options = {}) =>
  Layer.effect(SystemBackups, SystemBackups.make(options));
