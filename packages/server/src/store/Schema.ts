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

import * as Migration0030 from "./migrations/0030_baseline.ts";
import * as Migration0031 from "./migrations/0031_maintainer_role.ts";
import * as Migration0032 from "./migrations/0032_personal_alerts.ts";
import * as Migration0033 from "./migrations/0033_servers_resize.ts";
import * as Migration0034 from "./migrations/0034_unshared_start_order.ts";
import * as Migration0035 from "./migrations/0035_applied_config_json.ts";
import * as Migration0036 from "./migrations/0036_backups_not_needed.ts";
import * as Migration0037 from "./migrations/0037_offsite_system_backups.ts";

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
  "0030_baseline": Migration0030.migration,
  "0031_maintainer_role": Migration0031.migration,
  "0032_personal_alerts": Migration0032.migration,
  "0033_servers_resize": Migration0033.migration,
  "0034_unshared_start_order": Migration0034.migration,
  "0035_applied_config_json": Migration0035.migration,
  "0036_backups_not_needed": Migration0036.migration,
  "0037_offsite_system_backups": Migration0037.migration,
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
export const UPGRADE_FLOOR = { schema: 30, release: "v2026.12.12" } as const;
