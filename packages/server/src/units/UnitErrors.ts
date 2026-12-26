import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

/**
 * The registry would not say what a reference names now, with the organisation's credentials, so
 * nothing is pinned: no cached copy stands in.
 */
export class ImageUnresolved extends Schema.TaggedError<ImageUnresolved>()("ImageUnresolved", {
  image: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `Cannot resolve ${this.image} at its registry: ${this.detail}. Retry once the registry answers; for a private image, add a registry integration with credentials that can pull it.`;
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

/** The unit's last run is still open though its container ended: a pass must record how first. */
export class RunEndUnread extends Schema.TaggedError<RunEndUnread>()("RunEndUnread", {
  unitId: Ids.UnitId,
}) {
  override get message() {
    return `How the last run of ${this.unitId} ended is not recorded yet.`;
  }
}

/** The engine is back, but alloco has not finished recording its volumes again. */
export class EngineRecovering extends Schema.TaggedError<EngineRecovering>()(
  "EngineRecovering",
  {},
) {
  override get message() {
    return "The engine is back, and alloco is still recording its volumes again. Try again in a moment.";
  }
}
