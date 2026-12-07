import { Ownership } from "@alloco/contract";

export type HostUid = Ownership.HostUid;
export type HostGid = Ownership.HostGid;
export type ContainerUid = Ownership.ContainerUid;
export type ContainerGid = Ownership.ContainerGid;

export const { hostUid, hostGid, containerUid, containerGid, remapUid, remapGid } = Ownership;

export const HOST_ROOT_UID = hostUid(0);
export const HOST_ROOT_GID = hostGid(0);
