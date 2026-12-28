import * as SqliteMigrator from "@effect/sql-sqlite-bun/SqliteMigrator";

import * as Baseline from "./migrations/0042_baseline.ts";
import * as Migration0043 from "./migrations/0043_run_ready_late.ts";
import * as Migration0044 from "./migrations/0044_operation_abandon.ts";
import * as Migration0045 from "./migrations/0045_operation_resolution.ts";
import * as Migration0046 from "./migrations/0046_upload_landing.ts";
import * as Migration0047 from "./migrations/0047_stored_backup.ts";

/** Target WAL size cap after checkpoints (`PRAGMA journal_size_limit`). */
export const WAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;

/** Per-connection pragmas reapplied on every open (only `auto_vacuum` persists in the DB header). */
export const connectionPragmas = [
  "PRAGMA foreign_keys = ON",
  "PRAGMA synchronous = FULL",
  "PRAGMA auto_vacuum = INCREMENTAL",
  `PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`,
] as const;

const MIGRATIONS = {
  "0042_baseline": Baseline.migration,
  "0043_run_ready_late": Migration0043.migration,
  "0044_operation_abandon": Migration0044.migration,
  "0045_operation_resolution": Migration0045.migration,
  "0046_upload_landing": Migration0046.migration,
  "0047_stored_backup": Migration0047.migration,
};

export const migrations = SqliteMigrator.fromRecord(MIGRATIONS);

export const migrationsThrough = (id: number) =>
  SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => Number.parseInt(key, 10) <= id),
    ),
  );

export const LATEST_MIGRATION = Math.max(
  ...Object.keys(MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

export const UPGRADE_FLOOR = { schema: 42, release: "v2026.12.15" } as const;
