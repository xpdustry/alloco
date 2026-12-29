import { type Events, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { editingUnit } from "#storage/ManagedFilePlacement.ts";
import { attachMount, detachMount, type MountRequest } from "#storage/VolumeMounts.ts";
import { fetchVolume, volumeChanged } from "#storage/VolumeRows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import type { RecipeFiles } from "./UnitSpecs.ts";

const encodeEntries = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ key: Schema.String, value: Runtime.PatchScalar })),
  ),
);

export const writeFiles = Effect.fn("UnitWrites.writeFiles")(function* (
  files: RecipeFiles,
  now: number,
) {
  const sql = yield* WriteSql;
  const unit = yield* editingUnit;
  const dropFiles = Arr.dedupe([
    ...files.removed,
    ...Arr.map(files.keyPatches, (patch) => patch.target),
  ]);
  for (const target of dropFiles) {
    yield* sql`DELETE FROM managed_file WHERE unit_id = ${unit} AND target = ${target}`;
  }
  const dropPatches = Arr.dedupe([
    ...files.removed,
    ...Arr.map(files.managedFiles, (file) => file.target),
  ]);
  for (const target of dropPatches) {
    yield* sql`DELETE FROM key_patch WHERE unit_id = ${unit} AND target = ${target}`;
  }
  for (const file of files.managedFiles) {
    const id = yield* Ids.make("mfl");
    yield* sql`
      INSERT INTO managed_file
        (id, unit_id, target, kind, executable, content, created_at, updated_at)
      VALUES (${id}, ${unit}, ${file.target}, 'text', ${file.executable ? 1 : 0},
        ${file.content}, ${now}, ${now})
      ON CONFLICT (unit_id, target) DO UPDATE SET
        kind = 'text', blob_ref = NULL, content = excluded.content,
        executable = excluded.executable,
        revision = revision + 1, updated_at = excluded.updated_at
    `;
  }
  for (const patch of files.keyPatches) {
    const entries = yield* Effect.orDie(encodeEntries(patch.entries));
    yield* sql`
      INSERT INTO key_patch (unit_id, target, format, entries_json, created_at, updated_at)
      VALUES (${unit}, ${patch.target}, ${patch.format}, ${entries}, ${now}, ${now})
      ON CONFLICT (unit_id, target) DO UPDATE SET
        format = excluded.format, entries_json = excluded.entries_json,
        revision = revision + 1, updated_at = excluded.updated_at
    `;
  }
});

export const attachOwned = Effect.fn("UnitWrites.attachOwned")(function* (
  request: MountRequest,
  now: number,
) {
  const before = yield* fetchVolume(request.volumeId);
  const volume = yield* attachMount(request);
  return before.owner === null
    ? [volumeChanged(volume.projectId, volume.id, volume.revision, now)]
    : [];
});

/** Detaches and attaches volumes. One that keeps its path stays, and only `readOnly` changes. */
export const writeMounts = Effect.fn("UnitWrites.writeMounts")(function* (
  {
    attach,
    detach,
  }: {
    readonly attach: ReadonlyArray<Omit<MountRequest, "unitId" | "user">>;
    readonly detach: ReadonlyArray<Ids.VolumeId>;
  },
  user: MountRequest["user"],
  now: number,
) {
  const sql = yield* WriteSql;
  const unitId = yield* editingUnit;
  const kept = new Set<Ids.VolumeId>();
  for (const { volumeId, target, readOnly } of attach) {
    const [row] = yield* sql`
      UPDATE mount SET read_only = ${readOnly ? 1 : 0}
      WHERE unit_id = ${unitId} AND volume_id = ${volumeId} AND target = ${target}
      RETURNING volume_id
    `;
    if (row !== undefined) kept.add(volumeId);
  }
  for (const volumeId of detach) if (!kept.has(volumeId)) yield* detachMount(unitId, volumeId);
  const events: Array<Events.EventDraft> = [];
  for (const mount of attach) {
    if (kept.has(mount.volumeId)) continue;
    events.push(...(yield* attachOwned({ ...mount, unitId, user }, now)));
  }
  return events;
});
