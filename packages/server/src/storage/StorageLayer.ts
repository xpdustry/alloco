import * as Layer from "effect/Layer";

import * as VolumeStartLocks from "#locks/VolumeStartLocks.ts";

import * as DiskRoom from "./DiskRoom.ts";
import * as KeyPatches from "./KeyPatches.ts";
import * as ManagedFiles from "./ManagedFiles.ts";
import * as QuotaGuard from "./QuotaGuard.ts";
import * as VolumeProvisioner from "./VolumeProvisioner.ts";
import * as Volumes from "./Volumes.ts";
import * as VolumeWrites from "./VolumeWrites.ts";

export interface Options {
  /** Host directory holding volume allocations and seed staging. */
  readonly volumesDir?: string;
  /** Host directory holding root-only (`0700`) bind-mounted managed files per unit. */
  readonly managedDir?: string;
  /** Engine `userns-remap` offset applied to host IDs owned by containers. */
  readonly usernsRemapOffset?: number;
}

export const layer = (options: Options = {}) =>
  Layer.mergeAll(
    VolumeProvisioner.layer(options),
    ManagedFiles.layer(options),
    KeyPatches.layer(options),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Volumes.layer(options),
        VolumeWrites.layer,
        VolumeStartLocks.layer,
        DiskRoom.layer(options),
      ).pipe(Layer.provideMerge(QuotaGuard.layer)),
    ),
  );
