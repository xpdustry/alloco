import { System } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

const SettingsRow = Schema.Struct({
  builds: System.BuildSettings.pipe(Schema.fromJsonString, Schema.NullOr),
  build_settings_revision: Schema.Int,
});
const encodeSettings = Schema.encodeEffect(Schema.fromJsonString(System.BuildSettings));

const readRow = ReadSql.use((sql) =>
  sql`
    SELECT json_extract(settings_json, '$.builds') AS builds, build_settings_revision
    FROM installation WHERE singleton = 1
  `.pipe(
    Rows.one(SettingsRow),
    Effect.map((row) => ({
      settings: row.builds ?? System.DEFAULT_BUILD_SETTINGS,
      revision: row.build_settings_revision,
    })),
  ),
);

export const read = Effect.map(readRow, (row) => row.settings);

export const readRevised = Effect.map(readRow, (row): System.RevisedBuildSettings => ({
  ...row.settings,
  revision: row.revision,
}));

/** Updates build settings with optimistic revision locking; in-flight builds keep their submitted limits. */
export const write = Effect.fn("BuildSettings.write")(function* (
  edit: System.RevisedBuildSettings,
  now: number,
) {
  const sql = yield* WriteSql;
  const { revision, ...settings } = edit;
  const json = yield* Effect.orDie(encodeSettings(settings));
  const updated = yield* sql`
    UPDATE installation
    SET settings_json = json_set(settings_json, '$.builds', json(${json})),
      build_settings_revision = build_settings_revision + 1, updated_at = ${now}
    WHERE singleton = 1 AND build_settings_revision = ${revision}
    RETURNING singleton
  `;
  if (updated.length === 0) {
    return yield* Conflict.make({
      code: "stale_revision",
      detail: `The build settings changed since revision ${revision}. Reload and retry.`,
    });
  }
  return yield* readRevised;
});
