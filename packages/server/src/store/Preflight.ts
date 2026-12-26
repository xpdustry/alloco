import { FileMode } from "@alloco/contract";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Reactivity } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { SqlError } from "effect/sql";

import * as KeyFile from "./KeyFile.ts";
import * as StoreSchema from "./Schema.ts";
import {
  innermostMessage,
  type KeyRingCorrupt,
  type PreflightProblem,
  primaryResultCode,
  StoreBusy,
  StoreUnusable,
} from "./StoreErrors.ts";

export const DATABASE = "alloco.db";
/** Names the database in traces. Without it Tempo files every SQLite span under one shared
    "sqlite" node, merging alloco's database with other apps'. */
export const SPAN_ATTRIBUTES = { "db.namespace": DATABASE };
export const KEY_FILE = "master.key";
export const STAGED = "restore.alloco.db";
export const ASIDE = ".restoring";
export const SIDECARS = ["-wal", "-shm"] as const;

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const BUSY_TIMEOUT_MILLIS = 250;

/** `quick` runs `PRAGMA quick_check` (boot); `full` runs `PRAGMA integrity_check` (backups, restores, doctor). */
export type Depth = "quick" | "full";

export type Problem = PreflightProblem;
export type ProblemCode = Problem["code"];

export interface Inspection {
  /** `["ok"]` if sound, otherwise SQLite error lines. */
  readonly integrity: ReadonlyArray<string>;
  readonly schemaVersion: number;
  readonly installationId: string | null;
  readonly keyFingerprint: string | null;
}

export const isSound = (inspection: Pick<Inspection, "integrity">) =>
  inspection.integrity.length === 1 && inspection.integrity[0] === "ok";

const RESTORE = "alloco recover restore-db --backup <id>";

const restoreFix = (why: string) =>
  `${why}: stop alloco, then run \`${RESTORE}\` with the newest valid backup listed by \`alloco recover doctor\``;

const firstColumn = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Tuple([Schema.Union([Schema.String, Schema.Finite])])),
);
const decodeInstallation = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Tuple([Schema.String, Schema.NullOr(Schema.String)])),
);

const open = (filename: string) =>
  SqliteClient.make({
    filename,
    readonly: true,
    busyTimeout: BUSY_TIMEOUT_MILLIS,
    spanAttributes: SPAN_ATTRIBUTES,
  }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));

const columnOf = (sql: SqliteClient.SqliteClient, statement: string) =>
  sql
    .unsafe(statement)
    .values.pipe(Effect.flatMap(firstColumn), Effect.map(Arr.map(([value]) => String(value))));

const unreadable = (what: string): Problem => ({
  code: "database-unreadable",
  what,
  fix: "check free space and permissions on the data directory, then run `alloco recover doctor` again",
});

const reportsDamage = (error: unknown) => {
  const code = SqlError.isSqlError(error) ? primaryResultCode(error.reason.cause) : undefined;
  return code === 11 || code === 26; // SQLITE_CORRUPT or SQLITE_NOTADB
};

const inspect = Effect.fn("Preflight.inspect")(function* (filename: string, depth: Depth) {
  const failed = (error: unknown): Inspection | Problem => {
    const message = innermostMessage(error) ?? "no reason given";
    if (!reportsDamage(error)) {
      return unreadable(`SQLite could not check the database: ${message}`);
    }
    return { integrity: [message], schemaVersion: 0, installationId: null, keyFingerprint: null };
  };
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open(filename);
      const integrity = yield* columnOf(
        sql,
        depth === "full" ? "PRAGMA integrity_check" : "PRAGMA quick_check",
      );
      const tables = yield* columnOf(sql, "SELECT name FROM sqlite_schema WHERE type = 'table'");
      const [schemaVersion = "0"] = tables.includes("effect_sql_migrations")
        ? yield* columnOf(sql, "SELECT coalesce(max(migration_id), 0) FROM effect_sql_migrations")
        : [];
      const [installation] = tables.includes("installation")
        ? yield* sql
            .unsafe("SELECT id, key_fingerprint FROM installation WHERE singleton = 1")
            .values.pipe(Effect.flatMap(decodeInstallation))
        : [];
      const inspection: Inspection = {
        integrity: integrity.length === 0 ? ["no answer"] : integrity,
        schemaVersion: Number(schemaVersion),
        installationId: installation?.[0] ?? null,
        keyFingerprint: installation?.[1] ?? null,
      };
      return inspection;
    }),
  ).pipe(Effect.catch((error) => error.pipe(failed, Effect.succeed)));
});

const checkpoint = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ busy: Schema.Int, log: Schema.Int, checkpointed: Schema.Int })]),
);

/** SQLite validates the WAL salts, checksums and commit boundary. Only uncheckpointed frames count. */
const coversPage = Effect.fn("Preflight.coversPage")(function* (
  filename: string,
  pageSize: number,
  page: number,
) {
  const sql = yield* open(filename);
  const [{ busy, log, checkpointed }] = yield* sql
    .unsafe("PRAGMA wal_checkpoint(NOOP)")
    .pipe(Effect.flatMap(checkpoint));
  if (busy !== 0) return yield* StoreBusy.make({ operation: "check the WAL" });
  if (log <= checkpointed) return false;
  const fs = yield* FileSystem.FileSystem;
  const wal = yield* fs.open(`${filename}-wal`, { flag: "r" });
  // SQLite file format §4.1: 32-byte header, then the page number starts each 24-byte frame header.
  for (let frame = log - 1; frame >= checkpointed; frame -= 1) {
    yield* wal.seek(BigInt(32 + frame * (24 + pageSize)), "start");
    const number = yield* wal.readAlloc(4);
    if (Option.isNone(number) || number.value.length !== 4) return false;
    const bytes = number.value;
    if (new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0) === page) return true;
  }
  return false;
}, Effect.scoped);

const HEADER = "SQLite format 3\0";

const checkHeader = Effect.fn("Preflight.checkHeader")(function* (
  filename: string,
  damaged: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const name = filename.slice(filename.lastIndexOf("/") + 1);
  const size = Number((yield* fs.stat(filename)).size);
  const header = yield* Effect.scoped(
    Effect.flatMap(fs.open(filename, { flag: "r" }), (handle) => handle.readAlloc(100)),
  );
  const bytes = Option.getOrElse(header, () => new Uint8Array());
  if (bytes.length < 100 || new TextDecoder().decode(bytes.subarray(0, 16)) !== HEADER) {
    if (!damaged) return Option.none<Problem>();
    return Option.some<Problem>({
      code: "database-not-sqlite",
      what: `${name} is not a SQLite database: its header is missing or overwritten`,
      fix: restoreFix("put a good copy back"),
    });
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rawPageSize = view.getUint16(16);
  const pageSize = rawPageSize === 1 ? 65_536 : rawPageSize;
  const pages = view.getUint32(28);
  // The page count is only kept up to date while these two counters agree (SQLite file format §1.3.7).
  const countValid = view.getUint32(24) === view.getUint32(92);
  // A full disk can interrupt even a single page write. SQLite zero-fills short reads.
  const partial = size % pageSize !== 0;
  if (partial && !damaged && pageSize >= 512) {
    const covered = yield* coversPage(filename, pageSize, Math.ceil(size / pageSize));
    if (covered) return Option.none<Problem>();
  }
  if (pageSize < 512 || partial || (damaged && countValid && pages * pageSize > size)) {
    return Option.some<Problem>({
      code: "database-torn",
      what: `${name} is ${size} bytes, not the ${countValid ? pages * pageSize : `whole ${pageSize}-byte pages`} its header records: it was cut short`,
      fix: restoreFix("put a whole copy back"),
    });
  }
  return Option.none<Problem>();
});

export const vet = Effect.fn("Preflight.vet")(function* (options: {
  readonly file: string;
  readonly depth: Depth;
  /** Verifies `keyFile` against the DB fingerprint when provided. */
  readonly keyFile?: string | undefined;
}) {
  const partial = yield* checkHeader(options.file, false).pipe(
    Effect.catch((error) =>
      reportsDamage(error)
        ? Effect.succeedNone
        : Effect.succeedSome(unreadable(innermostMessage(error) ?? error.message)),
    ),
  );
  if (Option.isSome(partial)) return { inspection: null, problems: [partial.value] };
  const inspection = yield* inspect(options.file, options.depth);
  if ("code" in inspection) return { inspection: null, problems: [inspection] };
  const problems: Array<Problem> = [];
  if (!isSound(inspection)) {
    // A checkpoint writes page one before the tail. Trust its page count only to explain known damage.
    const torn = yield* checkHeader(options.file, true).pipe(
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isSome(torn)) return { inspection: null, problems: [torn.value] };
    problems.push({
      code: "database-corrupt",
      what: `the database fails SQLite's ${options.depth === "full" ? "integrity" : "quick"} check: ${inspection.integrity.slice(0, 3).join("; ")}`,
      fix: restoreFix("put back the newest backup that passes"),
    });
    return { inspection, problems };
  }
  if (inspection.schemaVersion > StoreSchema.LATEST_MIGRATION) {
    problems.push({
      code: "schema-newer",
      what: `the database has schema version ${inspection.schemaVersion}, newer than this alloco's ${StoreSchema.LATEST_MIGRATION}: a newer alloco migrated it`,
      fix: `run the alloco version that wrote it, or \`${RESTORE}\` with a backup this version took`,
    });
  }
  const floor = StoreSchema.UPGRADE_FLOOR;
  if (inspection.installationId !== null && inspection.schemaVersion < floor.schema) {
    problems.push({
      code: "schema-older",
      what: `the database has schema version ${inspection.schemaVersion}, older than the ${floor.schema} of ${floor.release}, the oldest this alloco upgrades: an alloco before ${floor.release} wrote it`,
      fix: `install alloco ${floor.release} first and start it once so it upgrades the database, then install this version`,
    });
  }
  if (inspection.installationId === null) {
    problems.push({
      code: "database-not-alloco",
      what: "the database does not contain an installation record: it is not an alloco database",
      fix: restoreFix("restore a valid alloco database"),
    });
  }
  if (options.keyFile !== undefined && inspection.installationId !== null) {
    const keyProblem = yield* KeyFile.checkKeyFile(options.keyFile, inspection.keyFingerprint).pipe(
      Effect.as(Option.none<Problem>()),
      Effect.catchTags({
        KeyRingCorrupt: (error) => Effect.succeedSome(keyProblemOf(error, inspection)),
        StoreError: (error) =>
          Effect.succeedSome<Problem>({
            code: "key-missing",
            what: `${KEY_FILE} cannot be read: ${error.message}`,
            fix: `make ${KEY_FILE} readable by the user alloco runs as`,
          }),
      }),
    );
    if (Option.isSome(keyProblem)) problems.push(keyProblem.value);
  }
  return { inspection, problems };
});

const keyProblemOf = (error: KeyRingCorrupt, inspection: Inspection): Problem => {
  if (inspection.keyFingerprint === null) {
    return {
      code: "key-orphaned",
      what: `${KEY_FILE} exists, but the database has no recorded key fingerprint: it is empty, truncated, or missing its -wal file`,
      fix: restoreFix("restore the database sealed by this key"),
    };
  }
  if (error.detail.startsWith("the staged key")) {
    return {
      code: "key-staged-unsafe",
      what: `${KEY_FILE} is missing, and ${error.detail}`,
      fix: `restore the original ${KEY_FILE} (mode 0600), or set the staged key to a private regular file (\`chmod 0600\`) so boot can install it`,
    };
  }
  return error.detail.startsWith("it is missing")
    ? {
        code: "key-missing",
        what: `${KEY_FILE} is missing, but the database is sealed with a key`,
        fix: `restore the original ${KEY_FILE} from your off-node backup (mode 0600); secrets cannot be decrypted without it`,
      }
    : {
        code: "key-mismatch",
        what: `${KEY_FILE} does not match the key that sealed this database (${error.detail})`,
        fix: `restore the matching ${KEY_FILE}, or run \`${RESTORE}\` with a backup sealed by this key`,
      };
};

const ownUid = () => process.getuid?.();

/**
 * False on Windows, where only the fake node runs (`bun run dev`): `stat` reports synthetic 0666/0777
 * modes, ACLs guard the user's temp directory, and Node cannot open a directory to fsync it.
 */
// oxlint-disable-next-line alloco/no-global-process-runtime -- store/ cannot reach host/, and the platform never changes within a process.
const POSIX = process.platform !== "win32";

/** Fsyncs `dir` so renames, links and unlinks inside it survive a crash. */
export const syncDirectory = (dir: string) =>
  POSIX
    ? Effect.scoped(
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          Effect.flatMap(fs.open(dir, { flag: "r" }), (handle) => handle.sync),
        ),
      )
    : Effect.void;

const privacy = Effect.fn("Preflight.privacy")(function* (
  target: string,
  label: string,
  expected: FileMode.FileMode,
  codes: { readonly mode: ProblemCode; readonly owner: ProblemCode },
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(target);
  const problems: Array<Problem> = [];
  // Require exact mode: wider leaks hashes/ciphertext, narrower blocks non-root writes.
  const mode = FileMode.fromStat(info.mode);
  if (POSIX && mode !== expected) {
    const octal = FileMode.toOctal(expected);
    problems.push({
      code: codes.mode,
      what: `${label} has mode ${FileMode.toOctal(mode)}; alloco keeps it at ${octal}`,
      fix: `chmod ${octal} ${target}`,
    });
  }
  const uid = ownUid();
  if (uid !== undefined && Option.isSome(info.uid) && info.uid.value !== uid) {
    problems.push({
      code: codes.owner,
      what: `${label} is owned by uid ${info.uid.value}, but alloco runs as uid ${uid}`,
      fix: `chown ${uid}:${process.getgid?.() ?? uid} ${target}`,
    });
  }
  return problems;
});

export const swapLeftovers = Effect.fn("Preflight.swapLeftovers")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = [...Arr.map(SIDECARS, (suffix) => `${DATABASE}${suffix}${ASIDE}`), STAGED];
  return yield* Effect.filter(names, (name) => fs.exists(path.join(dataDir, name)));
});

/**
 * Recovers an interrupted `restore-db` swap. If `STAGED` still exists, the rename never occurred
 * so sidecars move back; otherwise the restored DB is live and old sidecars are removed.
 */
export const settleSwap = Effect.fn("Preflight.settleSwap")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const left = yield* swapLeftovers(dataDir);
  if (left.length === 0) return left;
  const staged = left.includes(STAGED);
  for (const suffix of SIDECARS) {
    const aside = `${DATABASE}${suffix}${ASIDE}`;
    if (!left.includes(aside)) continue;
    if (staged) {
      yield* fs.rename(path.join(dataDir, aside), path.join(dataDir, `${DATABASE}${suffix}`));
    } else {
      yield* fs.remove(path.join(dataDir, aside));
    }
  }
  for (const suffix of ["", ...SIDECARS]) {
    yield* fs.remove(path.join(dataDir, `${STAGED}${suffix}`), { force: true });
  }
  yield* syncDirectory(dataDir);
  return left;
});

export interface Report {
  readonly database: "missing" | "empty" | "present";
  readonly inspection: Inspection | null;
  readonly problems: ReadonlyArray<Problem>;
}

/**
 * Checks `dataDir` permissions, leftover swaps, key file, and DB integrity. When `snapshotDir` is
 * given, copies the DB and sidecars there before opening so `dataDir` is untouched.
 */
export const check = Effect.fn("Preflight.check")(function* (options: {
  readonly dataDir: string;
  readonly depth: Depth;
  readonly snapshotDir?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { dataDir } = options;
  const file = path.join(dataDir, DATABASE);
  const keyFile = path.join(dataDir, KEY_FILE);
  const problems: Array<Problem> = [];
  if (!(yield* fs.exists(dataDir))) {
    const report: Report = { database: "missing", inspection: null, problems };
    return report;
  }
  problems.push(
    ...(yield* privacy(dataDir, `data directory ${dataDir}`, PRIVATE_DIRECTORY, {
      mode: "data-directory-mode",
      owner: "data-directory-owner",
    })),
  );
  const left = yield* swapLeftovers(dataDir);
  if (left.length > 0) {
    problems.push({
      code: "swap-unfinished",
      what: `a restore-db stopped part way and left ${left.join(", ")}`,
      fix: "run the same `alloco recover restore-db` again to finish it, or start alloco to keep the database that was live (boot puts it back)",
    });
  }
  const keyPresent = yield* fs.exists(keyFile);
  if (keyPresent) {
    problems.push(
      ...(yield* privacy(keyFile, KEY_FILE, PRIVATE_FILE, {
        mode: "key-mode",
        owner: "key-owner",
      })),
    );
  }
  const present = yield* fs.exists(file);
  const size = present ? Number((yield* fs.stat(file)).size) : 0;
  if (!present || size === 0) {
    if (keyPresent) {
      problems.push({
        code: "key-orphaned",
        what: `${DATABASE} is ${present ? "empty" : "missing"} while ${KEY_FILE} exists: this installation's database is gone`,
        fix: restoreFix("put its database back"),
      });
    }
    const report: Report = { database: present ? "empty" : "missing", inspection: null, problems };
    return report;
  }
  problems.push(
    ...(yield* privacy(file, DATABASE, PRIVATE_FILE, {
      mode: "database-mode",
      owner: "database-owner",
    })),
  );
  const snapshotDir = options.snapshotDir;
  // Do not open a world-readable DB or directory in place (even read-only open creates `-shm`).
  if (snapshotDir === undefined && problems.length > 0) {
    const report: Report = { database: "present", inspection: null, problems };
    return report;
  }
  const vetted = yield* snapshotDir === undefined
    ? vet({ file, depth: options.depth, keyFile })
    : Effect.gen(function* () {
        const copy = path.join(snapshotDir, DATABASE);
        for (const suffix of ["", ...SIDECARS]) {
          if (yield* fs.exists(`${file}${suffix}`)) {
            yield* fs.copyFile(`${file}${suffix}`, `${copy}${suffix}`);
          }
        }
        return yield* vet({ file: copy, depth: options.depth, keyFile });
      });
  problems.push(...vetted.problems);
  const report: Report = { database: "present", inspection: vetted.inspection, problems };
  return report;
});

export const ensure = Effect.fn("Preflight.ensure")(function* (options: {
  readonly dataDir: string;
  readonly depth: Depth;
}) {
  const report = yield* check(options).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        StoreUnusable.make({
          dataDir: options.dataDir,
          problems: [
            {
              code: "data-directory-mode",
              what: `${options.dataDir} cannot be read: ${error.message}`,
              fix: `make ${options.dataDir} readable by the user alloco runs as, then run \`alloco recover doctor\``,
            },
          ],
        }),
    }),
  );
  if (report.problems.length > 0) {
    return yield* StoreUnusable.make({ dataDir: options.dataDir, problems: report.problems });
  }
  return report;
});
