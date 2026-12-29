/** How the node paces its automatic starts: `installation.settings_json`'s `starts` key. */
import { System } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

const SettingsRow = Schema.Struct({
  starts: System.StartSettings.pipe(Schema.fromJsonString, Schema.NullOr),
  revision: Schema.Int,
});
const encodeSettings = Schema.encodeEffect(Schema.fromJsonString(System.StartSettings));

export const readRevised = ReadSql.use((sql) =>
  sql`
    SELECT json_extract(settings_json, '$.starts') AS starts, start_settings_revision AS revision
    FROM installation WHERE singleton = 1
  `.pipe(
    Rows.one(SettingsRow),
    Effect.map(({ starts, revision }): System.RevisedStartSettings => ({
      ...(starts ?? System.DEFAULT_START_SETTINGS),
      revision,
    })),
  ),
);

/** Saves the settings a caller read at `revision`: starts already under way keep their turn. */
export const write = Effect.fn("StartSettings.write")(function* (
  edit: System.RevisedStartSettings,
  now: number,
) {
  const sql = yield* WriteSql;
  const { revision, ...settings } = edit;
  const json = yield* Effect.orDie(encodeSettings(settings));
  const updated = yield* sql`
    UPDATE installation
    SET settings_json = json_set(settings_json, '$.starts', json(${json})),
      start_settings_revision = start_settings_revision + 1, updated_at = ${now}
    WHERE singleton = 1 AND start_settings_revision = ${revision}
    RETURNING singleton
  `;
  if (updated.length === 0) {
    return yield* Conflict.make({
      code: "stale_revision",
      detail: `The start settings changed since revision ${revision}. Reload and retry.`,
    });
  }
  return yield* readRevised;
});
