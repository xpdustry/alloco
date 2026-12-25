import { type Events, Ids } from "@alloco/contract";
import {
  type ContainerGid,
  type ContainerUid,
  containerGid,
  containerUid,
} from "@alloco/runtime/host/Ownership.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { NestedMountInvalid, VolumeOwnershipConflict } from "./StorageErrors.ts";
import { isBelow, isNormalizedTarget, longestPrefix, relativeTo } from "./VolumePaths.ts";
import { fetchVolume, volumeChanged, type VolumeRecord } from "./VolumeRows.ts";

interface User {
  readonly uid: number;
  readonly gid: number;
}

export interface MountRequest {
  readonly unitId: Ids.UnitId;
  readonly volumeId: Ids.VolumeId;
  readonly target: string;
  readonly readOnly: boolean;
  /** Container user, or `null` if the image user is not resolved yet (settled later by `settleOwnership`). */
  readonly user: User | null;
  readonly shareGroupGid: number | null;
}

const LocatedRow = Schema.Struct({
  volume_id: Ids.VolumeId,
  target: Schema.String,
  read_only: Schema.Literals([0, 1]),
  directory: Schema.String,
  owner_uid: Schema.Int,
  owner_gid: Schema.Int,
  share_group_gid: Schema.NullOr(Schema.Int),
});

const ownerOf = (uid: number, gid: number) => `${uid}:${gid}`;

const isOwner = (owner: User, user: User) => owner.uid === user.uid && owner.gid === user.gid;

const adopt = Effect.fn("Volumes.adopt")(function* (volume: VolumeRecord, user: User) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    UPDATE volume SET owner_uid = ${containerUid(user.uid)}, owner_gid = ${containerGid(user.gid)},
      revision = revision + 1, updated_at = ${now}
    WHERE id = ${volume.id} AND owner_uid IS NULL AND owner_gid IS NULL
  `;
  const adopted = yield* fetchVolume(volume.id);
  if (adopted.owner === null) return yield* Effect.die(`volume ${volume.id} kept no owner`);
  return { volume: adopted, owner: adopted.owner };
});

const owned = Effect.fn("Volumes.owned")(function* (found: VolumeRecord, request: MountRequest) {
  const user = request.user;
  if (user === null) return found;
  const { volume, owner } =
    found.owner === null ? yield* adopt(found, user) : { volume: found, owner: found.owner };
  const sharedGroup =
    volume.shareGroupGid !== null && request.shareGroupGid === volume.shareGroupGid;
  if (!isOwner(owner, user) && !sharedGroup) {
    return yield* VolumeOwnershipConflict.make({
      volumeId: volume.id,
      owner: ownerOf(owner.uid, owner.gid),
      requested: ownerOf(user.uid, user.gid),
    });
  }
  return volume;
});

const TargetRow = Schema.Struct({ target: Schema.String });

/**
 * Records a volume mount inside the caller's transaction.
 *
 * The first unit to mount an unowned volume adopts it; subsequent units must match that owner or
 * use the volume's share group (volumes in use are never re-chowned). Rejects nested mount paths
 * within the same unit.
 */
export const attachMount = Effect.fn("Volumes.attachMount")(function* (request: MountRequest) {
  const sql = yield* WriteSql;
  if (!isNormalizedTarget(request.target)) {
    return yield* NestedMountInvalid.make({
      target: request.target,
      reason: "use an absolute, normalized mount path",
    });
  }
  const others = yield* sql`SELECT target FROM mount WHERE unit_id = ${request.unitId}`.pipe(
    Rows.all(TargetRow),
  );
  const nested = Arr.findFirst(
    others,
    ({ target }) => isBelow(request.target, target) || isBelow(target, request.target),
  );
  if (Option.isSome(nested)) {
    return yield* NestedMountInvalid.make({
      target: request.target,
      reason: `overlaps the mount at ${nested.value.target}`,
    });
  }
  const found = yield* fetchVolume(request.volumeId);
  const volume = yield* owned(found, request);
  const taken = yield* sql`
    SELECT count(*) AS count FROM mount
    WHERE unit_id = ${request.unitId} AND (target = ${request.target} OR volume_id = ${volume.id})
  `.pipe(Rows.count);
  if (taken > 0) {
    return yield* NestedMountInvalid.make({
      target: request.target,
      reason: "this server already mounts this volume or uses this path",
    });
  }
  yield* sql`
    INSERT INTO mount (unit_id, volume_id, target, read_only)
    VALUES (${request.unitId}, ${volume.id}, ${request.target}, ${request.readOnly ? 1 : 0})
  `;
  return volume;
});

const MountedRow = Schema.Struct({ volume_id: Ids.VolumeId });

/** Rejects changing `unit` to `user` if it mounts a non-shared volume owned by another user. */
export const refuseForeignMounts = Effect.fn("Volumes.refuseForeignMounts")(function* (
  unit: Ids.UnitId,
  user: User,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`SELECT volume_id FROM mount WHERE unit_id = ${unit}`.pipe(
    Rows.all(MountedRow),
  );
  for (const row of rows) {
    const volume = yield* fetchVolume(row.volume_id);
    const owner = volume.owner;
    if (owner === null || volume.shareGroupGid !== null) continue;
    if (!isOwner(owner, user)) {
      return yield* VolumeOwnershipConflict.make({
        volumeId: volume.id,
        owner: ownerOf(owner.uid, owner.gid),
        requested: ownerOf(user.uid, user.gid),
      });
    }
  }
});

/**
 * Settles volume ownership for `unit` once its image user is known, inside the caller's
 * transaction. Adopts unowned volumes, rejects foreign-owned ones, and returns adoption events.
 */
export const settleOwnership = Effect.fn("Volumes.settleOwnership")(function* (
  unit: Ids.UnitId,
  user: User,
  now: number,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`SELECT volume_id FROM mount WHERE unit_id = ${unit}`.pipe(
    Rows.all(MountedRow),
  );
  const adopted: Array<Events.EventDraft> = [];
  for (const row of rows) {
    const volume = yield* fetchVolume(row.volume_id);
    if (volume.owner !== null) continue;
    const made = yield* adopt(volume, user);
    adopted.push(volumeChanged(made.volume.projectId, made.volume.id, made.volume.revision, now));
  }
  yield* refuseForeignMounts(unit, user);
  return adopted;
});

/**
 * Adopts an unowned volume for `user` inside the caller's transaction before any host writes
 * occur, ensuring disk ownership always matches the catalog. Returns an adoption event if claimed.
 */
export const claimVolume = Effect.fn("Volumes.claimVolume")(function* (
  volumeId: Ids.VolumeId,
  user: User,
  now: number,
) {
  const found = yield* fetchVolume(volumeId);
  const { volume, owner } =
    found.owner === null ? yield* adopt(found, user) : { volume: found, owner: found.owner };
  if (volume.shareGroupGid === null && !isOwner(owner, user)) {
    return yield* VolumeOwnershipConflict.make({
      volumeId: volume.id,
      owner: ownerOf(owner.uid, owner.gid),
      requested: ownerOf(user.uid, user.gid),
    });
  }
  return found.owner === null
    ? [volumeChanged(volume.projectId, volume.id, volume.revision, now)]
    : [];
});

export const detachMount = (unit: Ids.UnitId, volume: Ids.VolumeId) =>
  WriteSql.use((sql) =>
    sql`DELETE FROM mount WHERE unit_id = ${unit} AND volume_id = ${volume}`.pipe(Effect.asVoid),
  );

export interface VolumePath {
  readonly volumeId: Ids.VolumeId;
  readonly mountTarget: string;
  readonly directory: string;
  readonly relPath: string;
  readonly readOnly: boolean;
  readonly owner: { readonly uid: ContainerUid; readonly gid: ContainerGid };
  readonly shareGroupGid: ContainerGid | null;
}

const locateInVolume = Effect.fn("Volumes.locateInVolume")(function* (
  unit: Ids.UnitId,
  path: string,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT m.volume_id, m.target, m.read_only, a.directory, v.owner_uid, v.owner_gid,
      v.share_group_gid
    FROM mount m
    JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
    JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
    WHERE m.unit_id = ${unit}
  `.pipe(Rows.all(LocatedRow));
  const row = longestPrefix(rows, path, (candidate) => candidate.target);
  return Option.map(Option.fromNullishOr(row), (found): VolumePath => ({
    volumeId: found.volume_id,
    mountTarget: found.target,
    directory: found.directory,
    relPath: relativeTo(path, found.target),
    readOnly: found.read_only === 1,
    owner: { uid: containerUid(found.owner_uid), gid: containerGid(found.owner_gid) },
    shareGroupGid: found.share_group_gid === null ? null : containerGid(found.share_group_gid),
  }));
});

export const locate = (readDb: ReadDb["Service"], unit: Ids.UnitId, path: string) =>
  readDb.read(locateInVolume(unit, path));
