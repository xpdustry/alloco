import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import * as ProjectQuota from "../../host/ProjectQuota.ts";
import type { Resolved } from "../ContainerPolicy.ts";

const RANGE_IDS = 65_536;
/** The range systemd leaves to container managers (`UIDS-GIDS.md`, "Container UIDs"): slots 28672 to 32766. */
const FIRST_SLOT = 28_672;
const LAST_SLOT = 32_766;

/** The first host ID of a container's own 65536 user and group IDs. */
export const HostBase = Schema.Int.pipe(Schema.brand("HostBase"));
export type HostBase = typeof HostBase.Type;

export interface IdMapping {
  readonly containerID: number;
  readonly hostID: number;
  readonly size: number;
}

/**
 * The kernel refuses a nested user namespace the ID maps of a rootless builder, and an overlay of
 * an image's layers inside a user namespace shows their files as nobody's.
 */
export const mapsUsers = (resolved: Resolved) =>
  resolved.network.mode !== "host" &&
  resolved.systemPaths === "masked" &&
  !resolved.mounts.some(({ kind }) => kind === "image");

export const mappingsOf = (base: HostBase): ReadonlyArray<IdMapping> => [
  { containerID: 0, hostID: base, size: RANGE_IDS },
];

export const LAST_ID = RANGE_IDS - 1;

export const outside = (ids: ReadonlyArray<number>) =>
  ids.find((id) => !Number.isInteger(id) || id < 0 || id > LAST_ID);

/** Labels that make the snapshotter present a rootfs through the mapping, without a `chown`. */
export const snapshotLabels = (base: HostBase): Readonly<Record<string, string>> => ({
  "containerd.io/snapshot/uidmapping": `0:${base}:${RANGE_IDS}`,
  "containerd.io/snapshot/gidmapping": `0:${base}:${RANGE_IDS}`,
});

/** The lowest range none of `taken` uses; `None` when every one is in use. */
export const free = (taken: Iterable<HostBase>): Option.Option<HostBase> => {
  const slots = Arr.sort(
    Arr.map(Arr.fromIterable(taken), (base) => base / RANGE_IDS),
    Order.Number,
  );
  const slot = ProjectQuota.lowestFree(slots, FIRST_SLOT);
  return slot > LAST_SLOT ? Option.none() : Option.some(HostBase.make(slot * RANGE_IDS));
};
