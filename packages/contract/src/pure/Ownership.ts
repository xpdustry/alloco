/**
 * Branded UID/GID types for host and container namespaces. Zero imports so the panel can bundle
 * this without the Effect runtime.
 *
 * `HostUid`/`HostGid` are host-kernel IDs. Under Docker `userns-remap`, container IDs are shifted
 * on the host, so container IDs must pass through `remapUid`/`remapGid` before host filesystem calls.
 * `ContainerUid`/`ContainerGid` are IDs inside a container's user namespace (recipes, volume owners, `--user`).
 */

declare const HostUidBrand: unique symbol;
declare const HostGidBrand: unique symbol;
declare const ContainerUidBrand: unique symbol;
declare const ContainerGidBrand: unique symbol;

export type HostUid = number & { readonly [HostUidBrand]: "HostUid" };
export type HostGid = number & { readonly [HostGidBrand]: "HostGid" };
export type ContainerUid = number & { readonly [ContainerUidBrand]: "ContainerUid" };
export type ContainerGid = number & { readonly [ContainerGidBrand]: "ContainerGid" };

/** `uid_t` is unsigned 32-bit, and `(uid_t)-1` (`0xffff_ffff`) tells `chown` to leave the owner unchanged. */
const MAX_ID = 0xffff_fffe;

const isId = (value: number): boolean =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_ID;

export const isContainerUid = (value: number): value is ContainerUid => isId(value);
export const isContainerGid = (value: number): value is ContainerGid => isId(value);
const isHostUid = (value: number): value is HostUid => isId(value);
const isHostGid = (value: number): value is HostGid => isId(value);

/** Internal factory for already-validated IDs; out-of-range input is a bug. */
const checked =
  <T extends number>(is: (value: number) => value is T, kind: string) =>
  (value: number): T => {
    if (is(value)) return value;
    throw new RangeError(`${value} is not a ${kind}`);
  };

export const hostUid = checked(isHostUid, "host uid");
export const hostGid = checked(isHostGid, "host gid");
export const containerUid = checked(isContainerUid, "container uid");
export const containerGid = checked(isContainerGid, "container gid");

/** Default container user when an image specifies no user or root, kept clear of typical host UIDs. */
export const DEFAULT_APP_USER = { uid: containerUid(10_000), gid: containerGid(10_000) } as const;

/** Size of Docker's `dockremap` userns ID range (65,536 IDs). */
const REMAP_RANGE = 65_536;

/** Returns whether a `userns-remap` offset keeps the entire remapped range within 32-bit `uid_t`. */
export const isUsernsOffset = (offset: number): boolean =>
  isId(offset) && offset + REMAP_RANGE - 1 <= MAX_ID;

const offsetOf = (offset: number): number => {
  if (isId(offset)) return offset;
  throw new RangeError(`${offset} is not a user namespace offset`);
};

/** Maps a container UID to its host UID; throws if the offset overflows 32-bit `uid_t`. */
export const remapUid = (uid: ContainerUid, offset: number): HostUid =>
  hostUid(uid + offsetOf(offset));
export const remapGid = (gid: ContainerGid, offset: number): HostGid =>
  hostGid(gid + offsetOf(offset));
