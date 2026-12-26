/**
 * Database schema and migrations.
 *
 * - Each migration is a numbered file in `migrations/`, listed in `MIGRATIONS` in order; once
 *   shipped it never changes, schema changes add a new one. There are no down-migrations.
 * - The first is the whole schema at `UPGRADE_FLOOR`. The migrator skips any ID below the last one
 *   it ran, so only a new database runs it.
 * - Preflight refuses databases migrated by a newer build.
 * - Soft-deleted/revoked rows stay for history; enforce active uniqueness with partial indexes.
 */
import * as SqliteMigrator from "@effect/sql-sqlite-bun/SqliteMigrator";

import * as Migration0037 from "./migrations/0037_baseline.ts";
import * as Migration0038 from "./migrations/0038_unit_source.ts";
import * as Migration0039 from "./migrations/0039_backups_elsewhere.ts";
import * as Migration0040 from "./migrations/0040_unsaved_backups.ts";
import * as Migration0041 from "./migrations/0041_interrupted_write.ts";
import * as Migration0042 from "./migrations/0042_readable_checks.ts";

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
  "0037_baseline": Migration0037.migration,
  "0038_unit_source": Migration0038.migration,
  "0039_backups_elsewhere": Migration0039.migration,
  "0040_unsaved_backups": Migration0040.migration,
  "0041_interrupted_write": Migration0041.migration,
  "0042_readable_checks": Migration0042.migration,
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

/**
 * The oldest schema this build upgrades, and the release that ships it: upgrades from older ones
 * are no longer tested, so preflight refuses them. At a release, raise both to the release every
 * node already runs, normally the one before it, and fold the migrations up to it into the baseline.
 */
export const UPGRADE_FLOOR = { schema: 37, release: "v2026.12.13" } as const;
