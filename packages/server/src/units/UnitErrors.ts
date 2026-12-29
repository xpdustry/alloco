import { Ids } from "@alloco/contract";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

import type { Usage } from "#storage/Volumes.ts";

const OverCapVolume = Schema.Struct({
  volumeId: Ids.VolumeId,
  name: Schema.String,
  bytesUsed: Schema.Int,
  capBytes: Schema.Int,
  inodesUsed: Schema.Int,
  inodesCap: Schema.Int,
});

type OverCapVolume = typeof OverCapVolume.Type;

export const overCapOf = (usage: Usage): OverCapVolume => ({
  volumeId: usage.volumeId,
  name: usage.name,
  bytesUsed: usage.bytesUsed,
  capBytes: usage.capBytes,
  inodesUsed: usage.inodesUsed,
  inodesCap: inodeCapOf(usage.capBytes),
});

export const describeOverCap = (volume: Omit<OverCapVolume, "volumeId">) => {
  const { name, bytesUsed, capBytes, inodesUsed, inodesCap } = volume;
  const over = [
    ...(bytesUsed > capBytes ? [`${bytesUsed} of ${capBytes} bytes`] : []),
    ...(inodesUsed > inodesCap ? [`${inodesUsed} of ${inodesCap} entries`] : []),
  ];
  return `${name} holds ${over.join(" and ")}`;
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

/** The engine is back, but alloco has not finished recording its volumes again. */
export class EngineRecovering extends Schema.TaggedError<EngineRecovering>()(
  "EngineRecovering",
  {},
) {
  override get message() {
    return "The engine is back, and alloco is still recording its volumes again. Try again in a moment.";
  }
}
