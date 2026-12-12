import { Bytes } from "@alloco/contract/pure";

import { parseAmount } from "../ui/sliderStops.ts";

export const bytesOf = (gib: string) => {
  const amount = parseAmount(gib);
  return amount === null || amount === 0 ? null : Math.round(amount * Bytes.GiB);
};

export const capOf = (bytes: number) => String(Number((bytes / Bytes.GiB).toFixed(12)));

export const capProblem = (capBytes: number | null, used: number | undefined, entries?: number) => {
  if (capBytes === null) return "Disk limit must be greater than zero.";
  if (used !== undefined && capBytes < used) {
    return `This volume currently uses ${Bytes.format(used)}. The limit cannot be set lower.`;
  }
  const maximum = Bytes.inodeCapOf(capBytes);
  if (entries !== undefined && entries > maximum) {
    return `This volume has ${entries.toLocaleString("en")} files and directories. The new limit allows ${maximum.toLocaleString("en")}.`;
  }
  return null;
};

/** Default container UID/GID, offset from typical host UID 1000. */
export const DEFAULT_OWNER = 10_000;

export const ownerOf = (value: string) => {
  const id = Number(value);
  return value.trim() !== "" && Number.isInteger(id) && id >= 0 ? id : null;
};

export const volumeOwnerOf = (uid: string, gid: string) => {
  if (uid.trim() === "" && gid.trim() === "") return {};
  const ownerUid = ownerOf(uid);
  const ownerGid = ownerOf(gid);
  return ownerUid === null || ownerGid === null ? null : { ownerUid, ownerGid };
};
