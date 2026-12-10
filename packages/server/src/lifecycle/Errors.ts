import { Ids } from "@alloco/contract";
import { CpuSet } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

/** Re-exported engine faults so `api/` can map lifecycle errors without importing `engine/`. */
export type {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  EngineNotFound,
  EngineOffline,
  RootlessEngine,
} from "#engine/Errors.ts";

/** Re-exported backup-store faults so `api/` can map backup errors without importing `backup-store/`. */
export type { BackupDestinationInvalid, BackupStoreError } from "#backup-store/Errors.ts";

/** The registry would not say what a tag names now, so nothing is pinned: no cached copy stands in. */
export class ImageUnresolved extends Schema.TaggedError<ImageUnresolved>()("ImageUnresolved", {
  image: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `Cannot resolve ${this.image} at its registry: ${this.detail}. Retry once the registry answers, or name the image by digest (name@sha256:…).`;
  }
}

const OverCapVolume = Schema.Struct({
  volumeId: Ids.VolumeId,
  name: Schema.String,
  bytesUsed: Schema.Int,
  capBytes: Schema.Int,
  inodesUsed: Schema.Int,
  inodesCap: Schema.Int,
});

const describeOverCap = (volume: typeof OverCapVolume.Type) => {
  const bytesOver = volume.bytesUsed > volume.capBytes;
  const inodesOver = volume.inodesUsed > volume.inodesCap;
  if (bytesOver && inodesOver) {
    return `${volume.name} holds ${volume.bytesUsed} of ${volume.capBytes} bytes and ${volume.inodesUsed} of ${volume.inodesCap} entries`;
  }
  if (inodesOver) {
    return `${volume.name} holds ${volume.inodesUsed} of ${volume.inodesCap} entries`;
  }
  return `${volume.name} holds ${volume.bytesUsed} of ${volume.capBytes} bytes`;
};

/** Returned (HTTP 409) when a server is pinned to cores the node no longer offers. */
export class PinsUnavailable extends Schema.TaggedError<PinsUnavailable>()("PinsUnavailable", {
  unitId: Ids.UnitId,
  missing: Schema.Array(Schema.Int),
  usable: Schema.Array(Schema.Int),
}) {
  override get message() {
    return CpuSet.unavailable(this.missing, this.usable);
  }
}

/** Returned (HTTP 409) on soft-quota nodes when starting a unit with an over-cap writable volume. */
export class DiskLimitExceeded extends Schema.TaggedError<DiskLimitExceeded>()(
  "DiskLimitExceeded",
  {
    unitId: Ids.UnitId,
    volumes: Schema.Array(OverCapVolume),
  },
) {
  override get message() {
    const listed = Arr.map(this.volumes, describeOverCap);
    return `Over its disk limit: ${Arr.join(listed, "; ")}.`;
  }
}
