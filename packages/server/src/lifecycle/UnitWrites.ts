/** Transactional DB writes for unit variables, recipe files, new volumes, and mounts. */
import { Catalog, type Events, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { attachMount, detachMount, type MountRequest } from "#storage/VolumeMounts.ts";
import * as VolumeQuota from "#storage/VolumeQuota.ts";
import {
  allocationDirectoryOf,
  checkBudget,
  fetchVolume,
  refuseTakenName,
  volumeChanged,
} from "#storage/VolumeRows.ts";
import * as Rows from "#store/Rows.ts";

import type { RecipeFiles, StoredVariable } from "./UnitSpecs.ts";

const encodeEntries = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ key: Schema.String, value: Runtime.PatchScalar })),
  ),
);

const NewVolume = Schema.Struct({
  volumeId: Ids.VolumeId,
  name: Schema.String,
  capBytes: Schema.Int,
  shareGroupGid: Schema.NullOr(Schema.Int),
});
export type NewVolume = typeof NewVolume.Type;

const StoredMount = Schema.Struct({
  volumeId: Ids.VolumeId,
  target: Schema.String,
  readOnly: Schema.Boolean,
  shareGroupGid: Schema.NullOr(Schema.Int),
});

const TargetRow = Schema.Struct({ volume_id: Ids.VolumeId, target: Schema.String });

/**
 * Applies recipe-declared managed files and key patches, removing targets dropped from an older
 * revision and handling kind switches. Callers must record redactions via `ManagedFiles.recordRedactions`.
 */
export const writeFiles = Effect.fn("UnitWrites.writeFiles")(function* (
  unit: Ids.UnitId,
  files: RecipeFiles,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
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
        (id, unit_id, target, kind, executable, templated, content, created_at, updated_at)
      VALUES (${id}, ${unit}, ${file.target}, 'text', ${file.executable ? 1 : 0},
        ${file.templated ? 1 : 0}, ${file.content}, ${now}, ${now})
      ON CONFLICT (unit_id, target) DO UPDATE SET
        kind = 'text', blob_ref = NULL, content = excluded.content,
        executable = excluded.executable, templated = excluded.templated,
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

export const writeVariable = Effect.fn("UnitWrites.writeVariable")(function* (
  unit: Ids.UnitId,
  variable: StoredVariable,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const id = yield* Ids.make("var");
  const value = variable.kind === "value" ? variable.value : null;
  const sealed = variable.kind === "secret" ? variable.secretVersionId : null;
  yield* sql`
    INSERT INTO variable
      (id, project_id, unit_id, key, kind, value, secret_version_id, created_at, updated_at)
    VALUES (${id}, NULL, ${unit}, ${variable.key}, ${variable.kind}, ${value}, ${sealed}, ${now},
      ${now})
    ON CONFLICT (unit_id, key) WHERE unit_id IS NOT NULL DO UPDATE SET
      kind = excluded.kind, value = excluded.value, secret_version_id = excluded.secret_version_id,
      revision = revision + 1, updated_at = excluded.updated_at
  `;
});

export const insertVolume = Effect.fn("UnitWrites.insertVolume")(function* (
  project: Catalog.Project,
  volume: NewVolume,
  volumesDir: string,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* refuseTakenName(project.id, volume.name);
  yield* checkBudget(project.organisationId, volume.capBytes, null);
  const allocation = yield* Ids.make("val");
  const quotaProject = yield* VolumeQuota.nextQuotaProject;
  yield* sql`
    INSERT INTO volume (id, project_id, name, cap_bytes, share_group_gid, created_at, updated_at)
    VALUES (${volume.volumeId}, ${project.id}, ${volume.name}, ${volume.capBytes},
      ${volume.shareGroupGid}, ${now}, ${now})
  `;
  const directory = yield* allocationDirectoryOf(volumesDir, volume.volumeId, allocation);
  yield* sql`
    INSERT INTO volume_allocation (id, volume_id, directory, quota_project_id, created_at)
    VALUES (${allocation}, ${volume.volumeId}, ${directory}, ${quotaProject}, ${now})
  `;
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

export const writeMounts = Effect.fn("UnitWrites.writeMounts")(function* (
  unitId: Ids.UnitId,
  mounts: {
    readonly attach: ReadonlyArray<typeof StoredMount.Type>;
    readonly detach: ReadonlyArray<Ids.VolumeId>;
  },
  user: MountRequest["user"],
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const current = yield* sql`
    SELECT volume_id, target FROM mount WHERE unit_id = ${unitId}
  `.pipe(Rows.all(TargetRow));
  const kept = (mount: (typeof mounts.attach)[number]) =>
    Arr.some(current, (row) => row.volume_id === mount.volumeId && row.target === mount.target);
  const inPlace = Arr.filter(mounts.attach, kept);
  const attach = Arr.filter(mounts.attach, (mount) => !kept(mount));
  const detach = Arr.filter(
    mounts.detach,
    (volume) => !Arr.some(inPlace, (mount) => mount.volumeId === volume),
  );
  for (const mount of inPlace) {
    yield* sql`
      UPDATE mount SET read_only = ${mount.readOnly ? 1 : 0}
      WHERE unit_id = ${unitId} AND volume_id = ${mount.volumeId}
    `;
  }
  for (const volume of detach) yield* detachMount(unitId, volume);
  const events: Array<Events.EventDraft> = [];
  for (const mount of attach) {
    const adopted = yield* attachOwned(
      {
        unitId,
        volumeId: mount.volumeId,
        target: mount.target,
        readOnly: mount.readOnly,
        user,
        shareGroupGid: mount.shareGroupGid,
      },
      now,
    );
    events.push(...adopted);
  }
  return { events };
});
