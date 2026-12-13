/**
 * Enforces single-instance access to a data directory and update-in-flight boot gating.
 * Acquires `store.lock` for the boot scope before opening the store, then checks the update record.
 * Refuses to boot if `dataDir` has no database while backups of a prior installation exist.
 */
import { FileMode } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { Host } from "#host/Host.ts";
import * as Preflight from "#store/Preflight.ts";

import * as BackupManifests from "./BackupManifests.ts";
import * as ResumeCommand from "./ResumeCommand.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });

/**
 * Returns a boot refusal reason when an update is in progress and this container's ticket does not
 * match the active stage (`running` allows only the candidate, `rolling_back` allows none,
 * `awaiting_previous` allows only the previous node). `resume` is the command that finishes it.
 */
export const refusal = (
  record: UpdateRecord.UpdateRecord | undefined,
  ticket: string | undefined,
  resume = "alloco update resume",
): string | undefined => {
  if (record === undefined || UpdateRecord.isFinal(record.stage)) return undefined;
  const finish = `Finish it on the host: \`${resume}\``;
  switch (record.stage) {
    case "rolling_back":
      return `update ${record.updateId} is rolling back and restoring the store. ${finish}`;
    case "awaiting_previous":
      return ticket === UpdateRecord.ticketOf(record.updateId, "previous")
        ? undefined
        : `update ${record.updateId} rolled back and is starting the previous node; this container is not it. ${finish}`;
    case "running":
      return ticket === UpdateRecord.ticketOf(record.updateId, "candidate")
        ? undefined
        : `update ${record.updateId} to ${record.to.version} is running; this container is not the one it started. ${finish}`;
  }
};

class BootRefused extends Schema.TaggedError<BootRefused>()("BootRefused", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

export interface Options {
  readonly dataDir: string;
  /** Ticket from `ALLOCO_UPDATE_ID` when an updater started this container. */
  readonly updateId: string | undefined;
  /**
   * Directory holding `alloco.db` backups. Backups here with no database in `dataDir` indicate
   * a missing or unmounted data directory rather than a fresh installation.
   */
  readonly systemBackupsDir?: string | undefined;
}

/**
 * Refuses to initialize a fresh database when `dataDir` is empty but backups exist, because
 * booting fresh would orphan the prior installation's containers, volumes, and backups.
 */
const lostDataDir = Effect.fn("BootGuard.lostDataDir")(function* (
  dataDir: string,
  systemBackupsDir: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (systemBackupsDir === undefined) return undefined;
  const file = path.join(dataDir, Preflight.DATABASE);
  const present = yield* fs.stat(file).pipe(
    Effect.map((info) => Number(info.size) > 0),
    Effect.orElseSucceed(() => false),
  );
  if (present) return undefined;
  const backups = yield* BackupManifests.readLocal(systemBackupsDir).pipe(
    Effect.orElseSucceed((): ReadonlyArray<BackupManifests.Manifest> => []),
  );
  const [newest] = backups;
  if (newest === undefined) return undefined;
  return `${dataDir} holds no ${Preflight.DATABASE}, but ${systemBackupsDir} holds ${backups.length} backup(s) of an installation that ran here: the data directory is not mounted, or was emptied, and starting a new installation over it would orphan the old one's containers and volumes. Mount the node's data directory at ${dataDir}. If it is lost, put back its ${Preflight.KEY_FILE} and run \`alloco recover restore-db --backup ${newest.id}\`. To start a brand-new installation instead, move ${systemBackupsDir} aside first.`;
});

/** Holds `store.lock` for the layer scope; a boot refusal closes the scope and releases the lock. */
export const layer = ({ dataDir, updateId, systemBackupsDir }: Options) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const host = yield* Host;
      const lost = yield* lostDataDir(dataDir, systemBackupsDir);
      if (lost !== undefined) return yield* BootRefused.make({ reason: lost });
      yield* fs.makeDirectory(dataDir, { recursive: true, mode: PRIVATE_DIRECTORY });
      yield* host.acquireStoreLock(`${dataDir}/store.lock`);
      const record = yield* UpdateRecord.read(dataDir);
      const resume = Option.isSome(record)
        ? yield* ResumeCommand.of(dataDir, record.value)
        : undefined;
      const reason = refusal(Option.getOrUndefined(record), updateId, resume);
      if (reason !== undefined) return yield* BootRefused.make({ reason });
    }),
  );
