import { Catalog, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

type Named = Pick<Catalog.HealthVolume, "id" | "note" | "action">;

const Row = Schema.Struct({
  id: Ids.VolumeId,
  name: Schema.String,
  projectId: Ids.ProjectId,
  projectName: Schema.String,
  organisationId: Ids.OrgId,
  servers: Schema.fromJsonString(Catalog.HealthVolume.fields.servers),
});

export const describe = Effect.fn("HealthVolumes.describe")(function* <V extends Named>(
  volumes: ReadonlyArray<V>,
) {
  if (volumes.length === 0) return [];
  const sql = yield* ReadSql;
  const ids = Arr.map(volumes, ({ id }) => id);
  const rows = yield* sql`
    SELECT v.id, v.name, v.project_id AS "projectId", j.name AS "projectName", j.organisation_id AS "organisationId",
      (
        SELECT json_group_array(json_object('id', u.id, 'name', u.name) ORDER BY u.name)
        FROM mount m JOIN unit u ON u.id = m.unit_id AND u.deleted_at IS NULL
        WHERE m.volume_id = v.id
      ) AS servers
    FROM volume v JOIN project j ON j.id = v.project_id
    WHERE v.deleted_at IS NULL AND ${sql.in("v.id", ids)}
  `.pipe(Rows.all(Row));
  return Arr.flatMap(volumes, (volume) =>
    Arr.map(
      Arr.filter(rows, ({ id }) => id === volume.id),
      (row) => ({ ...volume, ...row }),
    ),
  );
});
