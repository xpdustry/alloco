import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { SqlError } from "effect/sql";

import * as KeyFile from "./KeyFile.ts";
import * as StoreSchema from "./Schema.ts";
import * as Sqlite from "./Sqlite.ts";
import {
  innermostMessage,
  type PreflightProblem,
  primaryResultCode,
  StoreUnusable,
} from "./StoreErrors.ts";

export const { DATABASE } = Sqlite;
export const KEY_FILE = "master.key";
/** The backup `restore-db` is about to swap in, and the suffix of the live sidecars it set aside. */
export const STAGED = "restore.alloco.db";
export const ASIDE = ".restoring";
export const SIDECARS = ["-wal", "-shm"] as const;

export const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
export const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

/** `PRAGMA quick_check` at boot, `PRAGMA integrity_check` for a backup, a restore and `alloco recover doctor`. */
export type Depth = "quick" | "full";

export type Problem = PreflightProblem;
export type ProblemCode = Problem["code"];

interface Inspection {
  /** `["ok"]` if sound, otherwise SQLite's error lines. */
  readonly integrity: ReadonlyArray<string>;
  readonly schemaVersion: number;
  readonly installationId: string | null;
  readonly keyFingerprint: string | null;
}

const isSound = ({ integrity }: Pick<Inspection, "integrity">) =>
  integrity.length === 1 && integrity[0] === "ok";

const RESTORE = "alloco recover restore-db --backup <id>";

const restoreFix = (why: string) =>
  `${why}: stop alloco, then run \`${RESTORE}\` with the newest valid backup. Without --backup, it lists them`;

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** What SQLite's refusal to read a file says of it. */
const unreadable = (error: unknown): Problem => {
  const code = SqlError.isSqlError(error) ? primaryResultCode(error.reason.cause) : undefined;
  const message = innermostMessage(error) ?? "no reason given";
  if (code === SQLITE_NOTADB) {
    return {
      code: "database-not-sqlite",
      what: `the file is not a SQLite database: its header is missing or overwritten`,
      fix: restoreFix("put a good copy back"),
    };
  }
  return code === SQLITE_CORRUPT
    ? corrupt(message)
    : {
        code: "database-unreadable",
        what: `SQLite could not check the database: ${message}`,
        fix: "check free space and permissions on the data directory, then try again",
      };
};

const corrupt = (detail: string): Problem => ({
  code: "database-corrupt",
  what: `the database fails SQLite's check: ${detail}`,
  fix: restoreFix("put back the newest backup that passes"),
});

const decodeText = Schema.decodeUnknownEffect(Schema.Array(Schema.Tuple([Schema.String])));
const decodeVersion = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Tuple([Schema.Int])]));
const decodeInstallation = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Tuple([Schema.String, Schema.NullOr(Schema.String)])),
);

const inspect = Effect.fn("Preflight.inspect")(function* (filename: string, depth: Depth) {
  const sql = yield* Sqlite.open(filename, { readonly: true });
  const values = (statement: string) => sql.unsafe(statement).values;
  const integrity = yield* Effect.flatMap(
    values(depth === "full" ? "PRAGMA integrity_check" : "PRAGMA quick_check"),
    decodeText,
  );
  const names = yield* Effect.flatMap(
    values("SELECT name FROM sqlite_schema WHERE type = 'table'"),
    decodeText,
  );
  const has = (table: string) => names.some(([name]) => name === table);
  const [[schemaVersion]] = has("effect_sql_migrations")
    ? yield* Effect.flatMap(
        values("SELECT coalesce(max(migration_id), 0) FROM effect_sql_migrations"),
        decodeVersion,
      )
    : [[0]];
  const [installation] = has("installation")
    ? yield* Effect.flatMap(
        values("SELECT id, key_fingerprint FROM installation WHERE singleton = 1"),
        decodeInstallation,
      )
    : [];
  const inspection: Inspection = {
    integrity: Arr.map(integrity, ([line]) => line),
    schemaVersion,
    installationId: installation?.[0] ?? null,
    keyFingerprint: installation?.[1] ?? null,
  };
  return inspection;
}, Effect.scoped);

/** What is wrong with the key file of a database whose fingerprint is `fingerprint`. */
const keyProblem = (file: string, fingerprint: string | null) =>
  KeyFile.readKey(file).pipe(
    Effect.map((key): Problem | undefined => {
      if (fingerprint === null) return undefined;
      if (key === undefined) {
        return {
          code: "key-missing",
          what: `${KEY_FILE} is missing, but the database is sealed with a key`,
          fix: `restore the original ${KEY_FILE} from your off-node backup (mode 0600); secrets cannot be decrypted without it`,
        };
      }
      return KeyFile.fingerprintOf(key) === fingerprint
        ? undefined
        : mismatch("it is not the key this database was sealed with");
    }),
    Effect.catchTags({
      KeyRingCorrupt: (error) => Effect.succeed(mismatch(error.detail)),
      StoreError: (error) =>
        Effect.succeed<Problem>({
          code: "key-missing",
          what: `${KEY_FILE} cannot be read: ${error.message}`,
          fix: `make ${KEY_FILE} readable by the user alloco runs as`,
        }),
    }),
  );

const mismatch = (detail: string): Problem => ({
  code: "key-mismatch",
  what: `${KEY_FILE} does not match the key that sealed this database (${detail})`,
  fix: `restore the matching ${KEY_FILE}, or run \`${RESTORE}\` with a backup sealed by this key`,
});

export const vet = Effect.fn("Preflight.vet")(function* (options: {
  readonly file: string;
  readonly depth: Depth;
  /** Checked against the fingerprint the database recorded. */
  readonly keyFile?: string | undefined;
}) {
  const inspected = yield* Effect.result(inspect(options.file, options.depth));
  if (inspected._tag === "Failure") {
    return { inspection: null, problems: [unreadable(inspected.failure)] };
  }
  const inspection = inspected.success;
  const { installationId, schemaVersion, integrity } = inspection;
  if (!isSound(inspection)) {
    return { inspection, problems: [corrupt(integrity.slice(0, 3).join("; "))] };
  }
  const problems: Array<Problem> = [];
  if (schemaVersion > StoreSchema.LATEST_MIGRATION) {
    problems.push({
      code: "schema-newer",
      what: `the database has schema version ${schemaVersion}, newer than this alloco's ${StoreSchema.LATEST_MIGRATION}: a newer alloco migrated it`,
      fix: `run the alloco version that wrote it, or \`${RESTORE}\` with a backup this version took`,
    });
  }
  const floor = StoreSchema.UPGRADE_FLOOR;
  if (installationId === null) {
    problems.push({
      code: "database-not-alloco",
      what: "the database does not contain an installation record: it is not an alloco database",
      fix: restoreFix("restore a valid alloco database"),
    });
  } else if (schemaVersion < floor.schema) {
    problems.push({
      code: "schema-older",
      what: `the database has schema version ${schemaVersion}, older than the ${floor.schema} of ${floor.release}, the oldest this alloco upgrades`,
      fix: `install alloco ${floor.release} first and start it once so it upgrades the database, then install this version`,
    });
  }
  if (options.keyFile !== undefined && installationId !== null) {
    const found = yield* keyProblem(options.keyFile, inspection.keyFingerprint);
    if (found !== undefined) problems.push(found);
  }
  return { inspection, problems };
});

/**
 * False on Windows, where only the fake node runs (`bun run dev`): `stat` reports synthetic modes
 * and Node cannot open a directory to fsync it.
 */
// oxlint-disable-next-line alloco/no-global-process-runtime -- host/ has no service for the platform, and it never changes within a process.
const POSIX = process.platform !== "win32";

/** Fsyncs `dir` so renames, links and unlinks inside it survive a crash. */
export const syncDirectory = (dir: string) =>
  POSIX
    ? Effect.scoped(
        FileSystem.FileSystem.use((fs) =>
          Effect.flatMap(fs.open(dir, { flag: "r" }), (handle) => handle.sync),
        ),
      )
    : Effect.void;

/** Refuses any mode but `expected`: a wider one leaks hashes and ciphertext, a narrower one breaks. */
const privacy = Effect.fn("Preflight.privacy")(function* (
  kind: "data-directory" | "database" | "key",
  target: string,
  expected: FileMode.FileMode,
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(target);
  const problems: Array<Problem> = [];
  const mode = FileMode.fromStat(info.mode);
  if (POSIX && mode !== expected) {
    const octal = FileMode.toOctal(expected);
    problems.push({
      code: `${kind}-mode`,
      what: `${target} has mode ${FileMode.toOctal(mode)}; alloco keeps it at ${octal}`,
      fix: `chmod ${octal} ${target}`,
    });
  }
  const uid = process.getuid?.();
  const owner = Option.getOrUndefined(info.uid);
  if (uid !== undefined && owner !== undefined && owner !== uid) {
    problems.push({
      code: `${kind}-owner`,
      what: `${target} is owned by uid ${owner}, but alloco runs as uid ${uid}`,
      fix: `chown ${uid}:${process.getgid?.() ?? uid} ${target}`,
    });
  }
  return problems;
});

export const swapLeftovers = Effect.fn("Preflight.swapLeftovers")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const names = [...Arr.map(SIDECARS, (suffix) => `${DATABASE}${suffix}${ASIDE}`), STAGED];
  return yield* Effect.filter(names, (name) => fs.exists(`${dataDir}/${name}`));
});

/**
 * Ends a `restore-db` that stopped part way. While `STAGED` exists its rename never happened, so
 * the live sidecars go back; after it the restored database is live and they are dropped.
 */
export const settleSwap = Effect.fn("Preflight.settleSwap")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const left = yield* swapLeftovers(dataDir);
  if (left.length === 0) return left;
  for (const suffix of SIDECARS) {
    const aside = `${DATABASE}${suffix}${ASIDE}`;
    if (!left.includes(aside)) continue;
    yield* left.includes(STAGED)
      ? fs.rename(`${dataDir}/${aside}`, `${dataDir}/${DATABASE}${suffix}`)
      : fs.remove(`${dataDir}/${aside}`);
  }
  for (const suffix of ["", ...SIDECARS]) {
    yield* fs.remove(`${dataDir}/${STAGED}${suffix}`, { force: true });
  }
  yield* syncDirectory(dataDir);
  return left;
});

interface Report {
  readonly database: "missing" | "empty" | "present";
  readonly inspection: Inspection | null;
  readonly problems: ReadonlyArray<Problem>;
}

/**
 * Checks a data directory: its modes and owners, an unfinished swap, the key and the database.
 * With `snapshotDir`, it opens a copy there, so `dataDir` stays untouched.
 */
export const check = Effect.fn("Preflight.check")(function* (options: {
  readonly dataDir: string;
  readonly depth: Depth;
  readonly snapshotDir?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { dataDir, snapshotDir } = options;
  const file = path.join(dataDir, DATABASE);
  const keyFile = path.join(dataDir, KEY_FILE);
  const problems: Array<Problem> = [];
  const reported = (
    database: Report["database"],
    inspection: Inspection | null = null,
  ): Report => ({
    database,
    inspection,
    problems,
  });
  if (!(yield* fs.exists(dataDir))) return reported("missing");
  problems.push(...(yield* privacy("data-directory", dataDir, PRIVATE_DIRECTORY)));
  const left = yield* swapLeftovers(dataDir);
  if (left.length > 0) {
    problems.push({
      code: "swap-unfinished",
      what: `a restore-db stopped part way and left ${left.join(", ")}`,
      fix: "run the same `alloco recover restore-db` again to finish it, or start alloco to keep the database that was live (boot puts it back)",
    });
  }
  const keyPresent = yield* fs.exists(keyFile);
  if (keyPresent) problems.push(...(yield* privacy("key", keyFile, PRIVATE_FILE)));
  const present = yield* fs.exists(file);
  if (!present || (yield* fs.stat(file)).size === 0n) {
    if (keyPresent) {
      problems.push({
        code: "key-orphaned",
        what: `${DATABASE} is ${present ? "empty" : "missing"} while ${KEY_FILE} exists: this installation's database is gone`,
        fix: restoreFix("put its database back"),
      });
    }
    return reported(present ? "empty" : "missing");
  }
  problems.push(...(yield* privacy("database", file, PRIVATE_FILE)));
  // Even a read-only open creates `-shm`, so it never opens a directory with the wrong mode.
  if (snapshotDir === undefined && problems.length > 0) return reported("present");
  if (snapshotDir !== undefined) {
    for (const suffix of ["", ...SIDECARS]) {
      if (yield* fs.exists(`${file}${suffix}`)) {
        yield* fs.copyFile(`${file}${suffix}`, path.join(snapshotDir, `${DATABASE}${suffix}`));
      }
    }
  }
  const vetted = yield* vet({
    file: path.join(snapshotDir ?? dataDir, DATABASE),
    depth: options.depth,
    keyFile,
  });
  problems.push(...vetted.problems);
  return reported("present", vetted.inspection);
});

export const unreadableDirectory = (
  dataDir: string,
  error: { readonly message: string },
): Problem => ({
  code: "data-directory-mode",
  what: `${dataDir} cannot be read: ${error.message}`,
  fix: `make ${dataDir} readable by the user alloco runs as, then try again`,
});

/** `check` at boot: any problem refuses the store. */
export const ensure = Effect.fn("Preflight.ensure")(function* (dataDir: string) {
  const report = yield* check({ dataDir, depth: "quick" }).pipe(
    Effect.mapError((error) =>
      StoreUnusable.make({
        dataDir,
        problems: [unreadableDirectory(dataDir, error)],
      }),
    ),
  );
  if (report.problems.length > 0) {
    return yield* StoreUnusable.make({ dataDir, problems: report.problems });
  }
  return report;
});
