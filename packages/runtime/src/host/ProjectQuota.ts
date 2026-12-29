import * as NodeFS from "node:fs";

import { Bytes } from "@alloco/contract";
import * as Effect from "effect/Effect";

import { QuotaError, QuotaUnavailable } from "./HostErrors.ts";
import * as Native from "./Native.ts";
import { DIRECTORY } from "./PinnedPath.ts";

export const inodeCapOf = Bytes.inodeCapOf;

/** Where each kind of directory's project IDs start, so that no two kinds share one. */
export const FIRST_PROJECT = { volume: 1000, build: 2 ** 30, rootfs: 2 ** 30 + 2 ** 29 } as const;

/** The lowest project id from `first` that `taken`, in ascending order, leaves free. */
export const lowestFree = (taken: Iterable<number>, first: number) => {
  let next = first;
  for (const id of taken) {
    if (id > next) break;
    if (id === next) next += 1;
  }
  return next;
};

/**
 * What a filesystem or kernel without project quotas answers. Any other code, such as EPERM, stays
 * an error: a refused call must not quietly turn a volume's hard limit soft.
 */
const UNAVAILABLE = new Set(["ENOTTY", "ENOSYS", "EOPNOTSUPP", "ENOTSUP"]);

export const refusal = (path: string, operation: string, cause: unknown) => {
  const errno = Native.codeOf(cause) ?? String(cause);
  return UNAVAILABLE.has(errno)
    ? QuotaUnavailable.make({ path, reason: `${operation}: ${errno}` })
    : QuotaError.make({ path, operation, errno });
};

const onDirectory = <A>(path: string, operation: string, use: (fd: number) => A) =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => NodeFS.openSync(path, DIRECTORY),
      catch: (cause) => refusal(path, "open", cause),
    }),
    (fd) => Effect.try({ try: () => use(fd), catch: (cause) => refusal(path, operation, cause) }),
    (fd) => Effect.sync(() => NodeFS.closeSync(fd)),
  );

export interface Limit {
  readonly projectId: number;
  readonly bytesCap: number;
  readonly inodesCap: number;
}

/** Puts `dir` and what is made below it in the project, and limits the project. */
export const setVolumeQuota = (dir: string, limit: Limit) =>
  onDirectory(dir, "set quota", (fd) => {
    Native.assignProject(fd, limit.projectId);
    Native.setProjectQuota(fd, limit.projectId, limit);
  });

/** The filesystem's record for `projectId`, whatever project `dir` is in. */
export const getVolumeQuotaUsage = (dir: string, projectId: number) =>
  onDirectory(dir, "read quota", (fd) => Native.projectQuotaOf(fd, projectId));

export const getVolumeProject = (dir: string) =>
  onDirectory(dir, "read project", (fd) => Native.projectOf(fd));
