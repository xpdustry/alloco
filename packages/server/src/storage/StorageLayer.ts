import * as VolumeStartLocks from "@alloco/core/locks/VolumeStartLocks.ts";
import * as Layer from "effect/Layer";

import * as DiskRoom from "./DiskRoom.ts";
import * as Compressions from "./files/FileCompressions.ts";
import * as KeyPatches from "./KeyPatches.ts";
import * as ManagedFiles from "./ManagedFiles.ts";
import * as VolumeProvisioner from "./VolumeProvisioner.ts";
import * as Volumes from "./VolumeService.ts";
import * as VolumeWrites from "./VolumeWrites.ts";

export interface Options {
  /** Host directory holding volume allocations and seed staging. */
  readonly volumesDir?: string;
  /** Host directory holding root-only (`0700`) bind-mounted managed files per unit. */
  readonly managedDir?: string;
}

export const layer = (options: Options = {}) =>
  Layer.mergeAll(VolumeProvisioner.layer, ManagedFiles.layer(options), KeyPatches.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Volumes.layer(options),
        VolumeWrites.layer,
        VolumeStartLocks.layer,
        DiskRoom.layer(options),
        Compressions.layer,
      ),
    ),
  );
