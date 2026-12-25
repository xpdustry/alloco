/**
 * Single source of truth for UID/GID and mode calculation when writing into a volume (Files,
 * managed files, key patches, seeds, extracts, restores).
 *
 * New entries belong to the volume owner (and share group with group-write on shared volumes).
 * Overwriting an existing file preserves its owner and mode, adding group-write on shared volumes.
 */
import { FileMode } from "@alloco/contract";
import { type HostGid, type HostUid, diskGid, diskUid } from "@alloco/runtime/host/Ownership.ts";

import { directoryModeOf, type VolumeOwner, type VolumeRecord } from "./VolumeRows.ts";

interface Existing {
  readonly uid: HostUid;
  readonly gid: HostGid;
  readonly mode: FileMode.FileMode;
}

export const ownershipIn = (volume: Pick<VolumeRecord, "shareGroupGid">, owner: VolumeOwner) => {
  const shared = volume.shareGroupGid !== null;
  const container = { uid: owner.uid, gid: volume.shareGroupGid ?? owner.gid };
  const host = { uid: diskUid(container.uid), gid: diskGid(container.gid) };
  return {
    shared,
    container,
    host,
    file: (mode: FileMode.FileMode, existing?: Existing) => {
      const kept = existing ?? { ...host, mode };
      return {
        uid: kept.uid,
        gid: shared ? host.gid : kept.gid,
        mode: shared ? FileMode.withGroupWrite(kept.mode) : kept.mode,
      };
    },
    directory: { ...host, mode: directoryModeOf(shared) },
  };
};
