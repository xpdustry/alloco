import * as VolumeStartLocks from "@alloco/core/locks/VolumeStartLocks.ts";
import * as Layer from "effect/Layer";

import * as DiskRoom from "./DiskRoom.ts";
import * as FileCompressions from "./files/FileCompressions.ts";
import * as ManagedFiles from "./ManagedFiles.ts";
import * as Volumes from "./Volumes.ts";
import * as VolumeWrites from "./VolumeWrites.ts";

export interface Options {
  /** Host directory holding volume allocations and seed staging. */
  readonly volumesDir?: string;
  /** Host directory holding root-only (`0700`) bind-mounted managed files per unit. */
  readonly managedDir?: string;
}

export const layer = (options: Options = {}) =>
  ManagedFiles.layer(options).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Volumes.layer(options),
        VolumeWrites.layer,
        VolumeStartLocks.layer,
        DiskRoom.layer(options),
        FileCompressions.layer,
      ),
    ),
  );
