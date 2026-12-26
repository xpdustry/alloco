/**
 * Runs read-only diagnostics on a data directory for `alloco recover doctor`, combining full boot preflight
 * with offline lock, update, backup, volume, and disk checks.
 */
import { Bytes, FileMode } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Reactivity } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { belowReserve, reserveOf } from "#storage/DiskRoom.ts";
import * as Preflight from "#store/Preflight.ts";

import * as BackupManifests from "./BackupManifests.ts";
import * as DoctorNode from "./DoctorNode.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

export interface Problem {
  readonly code:
    | Preflight.ProblemCode
    | "database-missing"
    | "update-unfinished"
    | "update-record-unreadable"
    | "updater-lock-held"
    | "backup-archive-missing"
    | "backup-manifest-unreadable"
    | "volume-directory-missing"
    | "disk-full"
    | DoctorNode.Problem["code"];
  readonly what: string;
  readonly fix: string;
}

interface Backup extends BackupManifests.Manifest {
  readonly archive: "present" | "missing" | "wrong-size";
}

export interface Report {
  readonly dataDir: string;
  /** Held while an alloco node or recovery command runs against `dataDir`. */
  readonly lock: "free" | "held";
  /** Held while `alloco update run` or `alloco install` runs against `dataDir`. */
  readonly updaterLock: "free" | "held";
  readonly update: UpdateRecord.UpdateRecord | null;
  readonly database: {
    readonly state: Preflight.Report["database"];
    readonly integrity: ReadonlyArray<string>;
    readonly schemaVersion: number | null;
    readonly installationId: string | null;
    /** True when the database records its sealing key fingerprint. */
    readonly sealed: boolean;
  };
  readonly keyRing: { readonly present: boolean; readonly mode: string | null };
  /** Ordered newest first. */
  readonly backups: ReadonlyArray<Backup>;
  readonly volumes: { readonly checked: number; readonly missing: number } | null;
  readonly node: DoctorNode.Report;
  readonly problems: ReadonlyArray<Problem>;
}

/** Returns `free` when `file` is missing (without creating it) or unlocked, and `held` when locked. */
const lockState = Effect.fn("Doctor.lockState")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  if (!(yield* fs.exists(file))) return "free" as const;
  return yield* host
    .acquireStoreLock(file)
    .pipe(
      Effect.scoped,
      Effect.as("free" as const),
      Effect.catchTags({ LockHeld: () => Effect.succeed("held" as const) }),
    );
});

const backupsOf = Effect.fn("Doctor.backupsOf")(function* (backupsDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { manifests, unreadable } = yield* BackupManifests.readLocal(backupsDir).pipe(
    Effect.map((read) => ({
      ...read,
      unreadable: Arr.map(read.unreadable, (name) => path.join(backupsDir, name)),
    })),
    Effect.orElseSucceed(() => ({ manifests: [], unreadable: [backupsDir] })),
  );
  const backups = yield* Effect.forEach(
    manifests,
    (manifest) =>
      fs.stat(path.join(backupsDir, manifest.object)).pipe(
        Effect.map((info): Backup["archive"] =>
          Number(info.size) === manifest.sizeBytes ? "present" : "wrong-size",
        ),
        Effect.orElseSucceed((): Backup["archive"] => "missing"),
        Effect.map((archive): Backup => ({ ...manifest, archive })),
      ),
    { concurrency: 4 },
  );
  return { backups, unreadable };
});

const decodeDirectories = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ volume_id: Schema.String, directory: Schema.String })),
);

const volumeDirectories = (file: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqliteClient.make({ filename: file, readonly: true }).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      );
      return yield* sql`
        SELECT a.volume_id, a.directory FROM volume_allocation a
        JOIN volume v ON v.id = a.volume_id
        WHERE a.released_at IS NULL AND v.deleted_at IS NULL
          AND json_extract(a.preparation_json, '$.directory') = 1
      `.pipe(Effect.flatMap(decodeDirectories));
    }),
  ).pipe(Effect.option);

/**
 * Checks only volume directories whose parent root exists in this process's mount namespace;
 * containers without the volumes bind mount would otherwise report every volume as missing.
 */
const volumeState = Effect.fn("Doctor.volumeState")(function* (
  file: string,
  snapshotFound: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!snapshotFound) return { report: null, problems: [] };
  const directories = yield* volumeDirectories(file);
  if (Option.isNone(directories)) return { report: null, problems: [] };
  const problems: Array<Problem> = [];
  let checked = 0;
  for (const { volume_id: volumeId, directory } of directories.value) {
    if (!(yield* fs.exists(path.dirname(directory)))) continue;
    checked++;
    if (yield* fs.exists(directory)) continue;
    problems.push({
      code: "volume-directory-missing",
      what: `volume ${volumeId} has no directory at ${directory}: its data is gone from this host`,
      fix: `restore volume ${volumeId} from one of its backups (Volumes › Backups › Restore), or recreate it empty with \`install -d -m 0700 ${directory}\` and start alloco`,
    });
  }
  return { report: { checked, missing: problems.length }, problems };
});

const updateState = Effect.fn("Doctor.updateState")(function* (dataDir: string) {
  return yield* UpdateRecord.read(dataDir).pipe(
    Effect.flatMap(
      Effect.fnUntraced(function* (found) {
        const record = Option.getOrNull(found);
        const isSettled = record === null || (yield* UpdateRecord.isSettled(dataDir, record));
        const problems: ReadonlyArray<Problem> =
          record !== null && !isSettled
            ? [
                {
                  code: "update-unfinished",
                  what: `update ${record.updateId} stopped while ${record.stage}`,
                  fix: "resume it: `alloco update resume`",
                },
              ]
            : [];
        return { record, problems };
      }),
    ),
    Effect.catch((error) =>
      Effect.succeed({
        record: null,
        problems: [
          {
            code: "update-record-unreadable" as const,
            what: error.message,
            fix: error.isDiskError
              ? UpdateRecord.DISK_ADVICE
              : error.isNewer === true
                ? "run `alloco update resume` with the alloco it names"
                : `run \`alloco node list\`: once no alloco-updater runs, move ${dataDir}/update.json aside and run \`alloco node start\``,
          },
        ],
      }),
    ),
  );
});

const MiB = 1024 * 1024;

/** Node Health's rule for a low disk (`belowReserve`), so the two never disagree. */
const diskState = Effect.fn("Doctor.diskState")(function* (dataDir: string) {
  const host = yield* Host;
  const storage = yield* Effect.option(host.storageOf(dataDir));
  if (Option.isNone(storage) || !belowReserve(storage.value)) return [];
  const reserve = Bytes.format(reserveOf(storage.value.totalBytes));
  const problem: Problem = {
    code: "disk-full",
    what: `The filesystem for ${dataDir} has ${Math.floor(storage.value.availableBytes / MiB)} MiB free, less than the ${reserve} kept for the host. alloco refuses backups and uploads on this filesystem, and writes may fail as it fills.`,
    fix: `Free up space on this filesystem (df -h ${dataDir}).`,
  };
  return [problem];
});

const keyRingState = Effect.fn("Doctor.keyRingState")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* Effect.option(fs.stat(file));
  return {
    present: Option.isSome(info),
    mode: Option.getOrNull(
      Option.map(info, (stat) => FileMode.toOctal(FileMode.fromStat(stat.mode))),
    ),
  };
});

const updaterLockHeld = (dataDir: string): Problem => ({
  code: "updater-lock-held",
  what: `an \`alloco update run\` or \`alloco install\` holds ${dataDir}/updater.lock and may move the node and its store`,
  fix: `let it finish before recovering anything (\`alloco update status\` says where it stands)`,
});

const databaseMissing = (
  state: "missing" | "empty",
  dataDir: string,
  backupsDir: string,
  backedUp: boolean,
): Problem => {
  const where = `${dataDir} holds ${state === "empty" ? "an empty" : "no"} ${Preflight.DATABASE}`;
  return backedUp
    ? {
        code: "database-missing",
        what: `${where}, yet ${backupsDir} holds backups of an installation: the node's data directory is not mounted, or was emptied`,
        fix: `mount the node's data directory at ${dataDir}; if it is lost, put back its ${Preflight.KEY_FILE} and \`alloco recover restore-db --backup <id>\``,
      }
    : {
        code: "database-missing",
        what: `${where}: alloco will start a brand-new installation here`,
        fix: `if this node held data, mount its data directory at ${dataDir}; otherwise start alloco`,
      };
};

const unreadableBackup = (file: string): Problem => ({
  code: "backup-manifest-unreadable",
  what: `${file} cannot be read, so alloco cannot list what it holds`,
  fix: `make it readable; if it is a damaged manifest, move it aside and restore its copy with \`alloco recover restore-db --backup <path of the .db file>\``,
});

const backupProblems = (
  backups: ReadonlyArray<Backup>,
  backupsDir: string,
  join: (...parts: Array<string>) => string,
): ReadonlyArray<Problem> =>
  backups.flatMap((backup): ReadonlyArray<Problem> =>
    backup.archive === "present"
      ? []
      : [
          {
            code: "backup-archive-missing",
            what: `backup ${backup.id} is listed, but its copy ${backup.object} is ${backup.archive === "missing" ? "missing" : `not the ${backup.sizeBytes} bytes its manifest records`}: it cannot be restored`,
            fix: `rm ${join(backupsDir, `${backup.id}${BackupManifests.SUFFIX}`)}${backup.archive === "missing" ? "" : ` ${join(backupsDir, backup.object)}`}`,
          },
        ],
  );

const naming = (backups: ReadonlyArray<Backup>) => {
  const usable = Arr.findFirst(backups, (backup) => backup.archive === "present");
  return (problem: Problem): Problem =>
    Option.match(usable, {
      onNone: () => problem,
      onSome: (backup) => ({
        ...problem,
        fix: problem.fix
          .replace("--backup <id>", `--backup ${backup.id}`)
          .replace(" with the newest backup `alloco recover doctor` lists", ""),
      }),
    });
};

export const examine = Effect.fn("Doctor.examine")(function* (options: {
  readonly dataDir: string;
  readonly backupsDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { dataDir, backupsDir } = options;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const snapshotDir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-doctor-" });
      const preflight = yield* Preflight.check({ dataDir, depth: "full", snapshotDir });
      const lock = yield* lockState(path.join(dataDir, "store.lock"));
      const updaterLock = yield* lockState(path.join(dataDir, "updater.lock"));
      const update = yield* updateState(dataDir);
      const { backups, unreadable } = yield* backupsOf(backupsDir);
      const inspection = preflight.inspection;
      const volumes = yield* volumeState(
        path.join(snapshotDir, Preflight.DATABASE),
        inspection !== null && Preflight.isSound(inspection),
      );
      const disk = yield* diskState(dataDir);
      const node = yield* DoctorNode.examine(dataDir);
      const problems = [
        ...disk,
        ...node.problems,
        ...update.problems,
        ...(updaterLock === "held" ? [updaterLockHeld(dataDir)] : []),
        ...(preflight.database === "present"
          ? []
          : [
              databaseMissing(
                preflight.database,
                dataDir,
                backupsDir,
                backups.length + unreadable.length > 0,
              ),
            ]),
        ...preflight.problems.map((problem): Problem =>
          lock === "held" &&
          [
            "database-torn",
            "database-corrupt",
            "database-not-sqlite",
            "database-not-alloco",
          ].includes(problem.code)
            ? {
                code: "database-unreadable",
                what: "the node is running and the database may have changed during the check",
                fix: "run `alloco recover doctor` again with the node stopped",
              }
            : problem,
        ),
        ...volumes.problems,
        ...backupProblems(backups, backupsDir, path.join),
        ...Arr.map(unreadable, unreadableBackup),
      ];
      const report: Report = {
        dataDir,
        lock,
        updaterLock,
        update: update.record,
        database: {
          state: preflight.database,
          integrity: inspection?.integrity ?? [],
          schemaVersion: inspection?.schemaVersion ?? null,
          installationId: inspection?.installationId ?? null,
          sealed: (inspection?.keyFingerprint ?? null) !== null,
        },
        keyRing: yield* keyRingState(path.join(dataDir, Preflight.KEY_FILE)),
        backups,
        volumes: volumes.report,
        node,
        problems: Arr.map(problems, naming(backups)),
      };
      return report;
    }),
  );
});
