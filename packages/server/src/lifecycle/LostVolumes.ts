/**
 * Node Health check for lost volumes: prepared volumes whose Docker engine volume disappeared
 * (e.g. `docker volume rm` or a moved data-root). Alloco never recreates them empty; an operator
 * must intervene.
 */
import { type Catalog, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import type { EngineShape } from "#engine/Objects.ts";
import { isPresent } from "#engine/VolumePresence.ts";
import type { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

type Check = Omit<Catalog.NodeHealthCheck, "ranAt">;

const RecordedRow = Schema.Struct({
  id: Ids.VolumeId,
  name: Schema.String,
  directory: Schema.String,
  engine_volume: Schema.String,
});

interface Lost {
  readonly volumeId: Ids.VolumeId;
  readonly name: string;
  readonly directory: string;
}

const NAMED = 10;

export const findLost = Effect.fn("LostVolumes.findLost")(function* (
  engine: EngineShape,
  readDb: ReadDb["Service"],
) {
  const recorded = yield* readDb.read(
    SqlClient.SqlClient.use((sql) =>
      sql`
        SELECT v.id, v.name, a.directory,
          json_extract(a.preparation_json, '$.engineVolume') AS engine_volume
        FROM volumes v JOIN volume_allocations a ON a.volume_id = v.id AND a.released_at IS NULL
        WHERE v.deleted_at IS NULL
          AND json_extract(a.preparation_json, '$.engineVolume') IS NOT NULL
        ORDER BY v.id
      `.pipe(Rows.all(RecordedRow)),
    ),
  );
  const lost = yield* Effect.forEach(
    recorded,
    (row) =>
      Effect.map(isPresent(engine, row.engine_volume, row.id), (present) =>
        present
          ? Option.none<Lost>()
          : Option.some({ volumeId: row.id, name: row.name, directory: row.directory }),
      ),
    { concurrency: 1 },
  );
  return Arr.getSomes(lost);
});

export const lostVolumesCheck = (lost: Option.Option<ReadonlyArray<Lost>>): Check => {
  const base = { id: "lost-volumes", title: "Lost engine volumes" };
  if (Option.isNone(lost)) {
    return {
      ...base,
      status: "report",
      found: "the engine did not answer for alloco's volumes",
      effect: "A volume Docker lost cannot be found.",
      fix: "Check again once Docker answers.",
    };
  }
  if (lost.value.length === 0) {
    return {
      ...base,
      status: "pass",
      found: "every prepared volume's engine volume is there",
      effect: "Servers start on, and backups copy, the volumes alloco prepared.",
      fix: null,
    };
  }
  const named = Arr.map(
    Arr.take(lost.value, NAMED),
    (volume) => `${volume.name} (${volume.volumeId}, data in ${volume.directory})`,
  );
  const more = lost.value.length - named.length;
  return {
    ...base,
    status: "degraded",
    found: `${lost.value.length} prepared volume${lost.value.length === 1 ? "'s" : "s'"} engine volume is gone: ${Arr.join(named, ", ")}${more > 0 ? ` and ${more} more` : ""}`,
    effect:
      "Their servers do not start and their backups and restores are refused: alloco never makes a lost engine volume again empty.",
    fix: "If Docker's data-root was moved or replaced, put it back and check again. Otherwise each volume's files are still in the directory named: copy out what you need, then delete the volume and create it again.",
  };
};
