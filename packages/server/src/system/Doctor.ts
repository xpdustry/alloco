/** What `alloco recover doctor` finds in a data directory. It changes nothing there. */
import { Bytes } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { belowReserve } from "#storage/DiskRoom.ts";
import * as Preflight from "#store/Preflight.ts";

import * as BackupManifests from "./BackupManifests.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

export interface Problem {
  readonly what: string;
  readonly fix: string;
}

const isLocked = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  // Taking the lock would create the file.
  if (!(yield* fs.exists(file))) return false;
  return yield* host.acquireStoreLock(file).pipe(
    Effect.scoped,
    Effect.as(false),
    Effect.catch(({ _tag }) => Effect.succeed(_tag === "LockHeld")),
  );
});

const updateProblems = (dataDir: string) =>
  UpdateRecord.read(dataDir).pipe(
    Effect.map((record): ReadonlyArray<Problem> => {
      if (Option.isNone(record) || record.value.next === "none") return [];
      const { kind, to } = record.value;
      const what = kind === "restart" ? "The last restart" : `The update to ${to.version}`;
      return [{ what: `${what} is not finished`, fix: "run `alloco update resume`" }];
    }),
    Effect.catch(({ message }) =>
      Effect.succeed([{ what: "The record of the last update cannot be read", fix: message }]),
    ),
  );

const diskProblems = Effect.fnUntraced(function* (dataDir: string) {
  const host = yield* Host;
  const storage = yield* Effect.option(host.storageOf(dataDir));
  return Arr.map(
    Option.toArray(Option.filter(storage, belowReserve)),
    ({ availableBytes }): Problem => ({
      what: `The disk of ${dataDir} has only ${Bytes.format(availableBytes)} free`,
      fix: `free up space on it (\`df -h ${dataDir}\`)`,
    }),
  );
});

/** A copy taken while the node writes can look damaged when the database is not. */
const tornWhileRunning = ({ code }: Preflight.Problem) =>
  code === "database-corrupt" ||
  code === "database-not-sqlite" ||
  code === "database-not-alloco" ||
  code === "database-unreadable";

export const examine = Effect.fn("Doctor.examine")(function* (options: {
  readonly dataDir: string;
  readonly backupsDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const { dataDir, backupsDir } = options;
  const isRunning = yield* isLocked(`${dataDir}/store.lock`);
  const snapshotDir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-doctor-" });
  const { database, inspection, problems } = yield* Preflight.check({
    dataDir,
    depth: "full",
    snapshotDir,
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        database: "unreadable" as const,
        inspection: null,
        problems: [Preflight.unreadableDirectory(dataDir, error)],
      }),
    ),
  );
  const { manifests, broken } = yield* BackupManifests.readLocal(backupsDir).pipe(
    Effect.map((read) => ({ ...read, broken: read.broken.map((name) => `${backupsDir}/${name}`) })),
    Effect.orElseSucceed(() => ({ manifests: [], broken: [backupsDir] })),
  );
  // With a key beside it, `problems` already says that the database is gone.
  const missing: Problem = {
    what: `${dataDir} does not contain a database`,
    fix:
      manifests.length + broken.length === 0
        ? "if this node had data, mount its data directory there. If the node is new, start alloco"
        : `mount the node's data directory there. If it is lost, put its ${Preflight.KEY_FILE} back, then run \`alloco recover restore-db\` with one of the backups`,
  };
  const found: ReadonlyArray<Problem> = [
    ...(yield* diskProblems(dataDir)),
    ...(yield* updateProblems(dataDir)),
    ...((database === "missing" || database === "empty") &&
    !Arr.some(problems, ({ code }) => code === "key-orphaned" || code === "swap-unfinished")
      ? [missing]
      : []),
    ...Arr.map(problems, (problem) =>
      isRunning && tornWhileRunning(problem)
        ? {
            what: "The database could not be checked while the node runs",
            fix: "run `alloco node stop`, then `alloco recover doctor` again",
          }
        : problem,
    ),
    ...Arr.map(broken, (file) => ({
      what: `The backup ${file} cannot be read, or its .db file is gone`,
      fix: "make it readable. If it is damaged, move it away. `alloco recover restore-db --backup` also takes the path of a .db file",
    })),
  ];
  return {
    dataDir,
    isRunning,
    database,
    installationId: inspection?.installationId ?? null,
    backups: Arr.map(manifests, ({ id, kind, createdAt }) => ({ id, kind, createdAt })),
    problems: found,
  };
}, Effect.scoped);
