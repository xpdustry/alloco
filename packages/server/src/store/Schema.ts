/**
 * Database schema and migrations.
 *
 * - Each migration is a numbered file in `migrations/`, listed in `MIGRATIONS` in order; once
 *   shipped it never changes, schema changes add a new one. There are no down-migrations.
 * - Preflight refuses databases migrated by a newer build.
 * - Soft-deleted/revoked rows stay for history; enforce active uniqueness with partial indexes.
 */
import * as SqliteMigrator from "@effect/sql-sqlite-node/SqliteMigrator";

import * as Migration0001 from "./migrations/0001_schema.ts";
import * as Migration0002 from "./migrations/0002_node_permissions.ts";
import * as Migration0003 from "./migrations/0003_domain_verification.ts";
import * as Migration0004 from "./migrations/0004_readiness_alerts.ts";
import * as Migration0005 from "./migrations/0005_integration_zone_status.ts";
import * as Migration0006 from "./migrations/0006_registry_credentials.ts";
import * as Migration0007 from "./migrations/0007_build_args.ts";
import * as Migration0008 from "./migrations/0008_domain_routing.ts";
import * as Migration0009 from "./migrations/0009_approved_domains.ts";
import * as Migration0010 from "./migrations/0010_backup_transfers.ts";
import * as Migration0011 from "./migrations/0011_panel_links.ts";
import * as Migration0012 from "./migrations/0012_invite_scopes.ts";
import * as Migration0013 from "./migrations/0013_build_page.ts";
import * as Migration0014 from "./migrations/0014_history_seq.ts";
import * as Migration0015 from "./migrations/0015_builtin_recipes.ts";
// 0016 is unused. The migrator skips any id below the last one it ran: never ship one out of order.
import * as Migration0017 from "./migrations/0017_discord_alerts.ts";
import * as Migration0018 from "./migrations/0018_tokens_follow_owner.ts";
import * as Migration0019 from "./migrations/0019_primary_domains.ts";
import * as Migration0020 from "./migrations/0020_node_settings.ts";
import * as Migration0021 from "./migrations/0021_tokens_follow_owner_never.ts";
import * as Migration0022 from "./migrations/0022_project_looks.ts";
import * as Migration0023 from "./migrations/0023_session_views.ts";
import * as Migration0024 from "./migrations/0024_pins.ts";
import * as Migration0025 from "./migrations/0025_managed_file_templates.ts";
import * as Migration0026 from "./migrations/0026_direct_primary_domains.ts";
import * as Migration0027 from "./migrations/0027_token_last_used.ts";
import * as Migration0028 from "./migrations/0028_token_permissions.ts";
import * as Migration0029 from "./migrations/0029_role_permissions.ts";
import * as Migration0030 from "./migrations/0030_console_exec.ts";
import * as Migration0031 from "./migrations/0031_maintainer_role.ts";
import * as Migration0032 from "./migrations/0032_personal_alerts.ts";
import * as Migration0033 from "./migrations/0033_servers_resize.ts";
import * as Migration0034 from "./migrations/0034_unshared_start_order.ts";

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
  "0001_schema": Migration0001.migration,
  "0002_node_permissions": Migration0002.migration,
  "0003_domain_verification": Migration0003.migration,
  "0004_readiness_alerts": Migration0004.migration,
  "0005_integration_zone_status": Migration0005.migration,
  "0006_registry_credentials": Migration0006.migration,
  "0007_build_args": Migration0007.migration,
  "0008_domain_routing": Migration0008.migration,
  "0009_approved_domains": Migration0009.migration,
  "0010_backup_transfers": Migration0010.migration,
  "0011_panel_links": Migration0011.migration,
  "0012_invite_scopes": Migration0012.migration,
  "0013_build_page": Migration0013.migration,
  "0014_history_seq": Migration0014.migration,
  "0015_builtin_recipes": Migration0015.migration,
  "0017_discord_alerts": Migration0017.migration,
  "0018_tokens_follow_owner": Migration0018.migration,
  "0019_primary_domains": Migration0019.migration,
  "0020_node_settings": Migration0020.migration,
  "0021_tokens_follow_owner_never": Migration0021.migration,
  "0022_project_looks": Migration0022.migration,
  "0023_session_views": Migration0023.migration,
  "0024_pins": Migration0024.migration,
  "0025_managed_file_templates": Migration0025.migration,
  "0026_direct_primary_domains": Migration0026.migration,
  "0027_token_last_used": Migration0027.migration,
  "0028_token_permissions": Migration0028.migration,
  "0029_role_permissions": Migration0029.migration,
  "0030_console_exec": Migration0030.migration,
  "0031_maintainer_role": Migration0031.migration,
  "0032_personal_alerts": Migration0032.migration,
  "0033_servers_resize": Migration0033.migration,
  "0034_unshared_start_order": Migration0034.migration,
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
 * node already runs, normally the one before it. Fresh installs run every migration all the same.
 */
export const UPGRADE_FLOOR = { schema: 30, release: "v2026.12.12" } as const;
