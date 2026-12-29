import { type Events, Ids } from "@alloco/contract";
import { containerGid, containerUid } from "@alloco/runtime/host/Ownership.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { NestedMountInvalid, VolumeOwnershipConflict } from "./StorageErrors.ts";
import { isBelow, isNormalizedTarget } from "./VolumePaths.ts";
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
  /** `null` until the image's user is known. `settleOwnership` decides then. */
  readonly user: User | null;
  readonly shareGroupGid: number | null;
}

const MountRow = Schema.Struct({ volumeId: Ids.VolumeId, target: Schema.String });

const mountsOf = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`SELECT volume_id AS "volumeId", target FROM mount WHERE unit_id = ${unit}`.pipe(
      Rows.all(MountRow),
    ),
  );

/**
 * Gives a volume without an owner to `user`, and refuses one of another owner unless they share it.
 * A volume in use never changes owner.
 */
const own = Effect.fn("Volumes.own")(function* (found: VolumeRecord, user: User, shared: boolean) {
  const { owner } = found;
  if (owner !== null) {
    if (shared || (owner.uid === user.uid && owner.gid === user.gid)) return found;
    return yield* VolumeOwnershipConflict.make({
      volumeId: found.id,
      owner: `${owner.uid}:${owner.gid}`,
      requested: `${user.uid}:${user.gid}`,
    });
  }
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    UPDATE volume SET owner_uid = ${containerUid(user.uid)}, owner_gid = ${containerGid(user.gid)},
      revision = revision + 1, updated_at = ${now}
    WHERE id = ${found.id}
  `;
  return yield* fetchVolume(found.id);
});

/** Mounts a volume on a unit in the caller's transaction. */
export const attachMount = Effect.fn("Volumes.attachMount")(function* (request: MountRequest) {
  const { shareGroupGid, target, unitId, user, volumeId } = request;
  const refuse = (reason: string) => NestedMountInvalid.make({ target, reason });
  if (!isNormalizedTarget(target)) return yield* refuse("use an absolute, normalized mount path");
  const mounts = yield* mountsOf(unitId);
  const nested = mounts.find(
    (mount) => isBelow(target, mount.target) || isBelow(mount.target, target),
  );
  if (nested !== undefined) return yield* refuse(`overlaps the mount at ${nested.target}`);
  const found = yield* fetchVolume(volumeId);
  const shared = found.shareGroupGid !== null && shareGroupGid === found.shareGroupGid;
  const volume = user === null ? found : yield* own(found, user, shared);
  if (mounts.some((mount) => mount.target === target || mount.volumeId === volumeId)) {
    return yield* refuse("this server already mounts this volume or uses this path");
  }
  const sql = yield* WriteSql;
  yield* sql`
    INSERT INTO mount (unit_id, volume_id, target, read_only)
    VALUES (${unitId}, ${volumeId}, ${target}, ${request.readOnly ? 1 : 0})
  `;
  return volume;
});

/** Settles in the caller's transaction who owns a volume, before anything is written to its files. */
export const claimVolume = Effect.fn("Volumes.claimVolume")(function* (
  id: Ids.VolumeId,
  user: User,
  now: number,
) {
  const found = yield* fetchVolume(id);
  const volume = yield* own(found, user, found.shareGroupGid !== null);
  return found.owner === null
    ? [volumeChanged(volume.projectId, volume.id, volume.revision, now)]
    : [];
});

/** Claims every volume `unit` mounts, once the user of its image is known. */
export const settleOwnership = Effect.fn("Volumes.settleOwnership")(function* (
  unit: Ids.UnitId,
  user: User,
  now: number,
) {
  const events: Array<Events.EventDraft> = [];
  for (const { volumeId } of yield* mountsOf(unit)) {
    const claimed = yield* claimVolume(volumeId, user, now);
    events.push(...claimed);
  }
  return events;
});

export const detachMount = (unit: Ids.UnitId, volume: Ids.VolumeId) =>
  WriteSql.use((sql) =>
    sql`DELETE FROM mount WHERE unit_id = ${unit} AND volume_id = ${volume}`.pipe(Effect.asVoid),
  );
