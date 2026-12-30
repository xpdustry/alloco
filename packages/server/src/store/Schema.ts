import * as SqliteMigrator from "@effect/sql-sqlite-bun/SqliteMigrator";
import * as Record from "effect/Record";

import * as Baseline from "./migrations/0042_baseline.ts";
import * as Migration0043 from "./migrations/0043_run_ready_late.ts";
import * as Migration0044 from "./migrations/0044_operation_abandon.ts";
import * as Migration0045 from "./migrations/0045_operation_resolution.ts";
import * as Migration0046 from "./migrations/0046_upload_landing.ts";
import * as Migration0047 from "./migrations/0047_stored_backup.ts";
import * as Migration0048 from "./migrations/0048_no_port_forward.ts";
import * as Migration0049 from "./migrations/0049_run_paused.ts";
import * as Migration0050 from "./migrations/0050_unit_rollback.ts";
import * as Migration0051 from "./migrations/0051_dockerfile_source.ts";

/** Target WAL size cap after checkpoints (`PRAGMA journal_size_limit`). */
export const WAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;

const MIGRATIONS = {
  "0042_baseline": Baseline.migration,
  "0043_run_ready_late": Migration0043.migration,
  "0044_operation_abandon": Migration0044.migration,
  "0045_operation_resolution": Migration0045.migration,
  "0046_upload_landing": Migration0046.migration,
  "0047_stored_backup": Migration0047.migration,
  "0048_no_port_forward": Migration0048.migration,
  "0049_run_paused": Migration0049.migration,
  "0050_unit_rollback": Migration0050.migration,
  "0051_dockerfile_source": Migration0051.migration,
};

export const LATEST_MIGRATION = Math.max(
  ...Object.keys(MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

export const migrationsThrough = (id: number) =>
  SqliteMigrator.fromRecord(Record.filter(MIGRATIONS, (_, key) => Number.parseInt(key, 10) <= id));

/** The oldest database this build upgrades, and the release that wrote it. */
export const UPGRADE_FLOOR = { schema: 42, release: "v2026.12.15" } as const;
