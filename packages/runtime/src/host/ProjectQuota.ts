import { Bytes } from "@alloco/contract";
import * as Effect from "effect/Effect";

import { QuotaError, QuotaUnavailable } from "./HostErrors.ts";
import type { HostShape } from "./HostResults.ts";
import * as Native from "./Native.ts";
import * as VolumeRoots from "./VolumeRoots.ts";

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
 * Errnos meaning the filesystem or kernel has no project quotas at all (ENOTTY, ENOSYS, EOPNOTSUPP).
 * EPERM, EACCES, EINVAL and ESRCH mean quotas exist but this call was refused: they stay errors
 * rather than quietly turning a volume's hard limit soft.
 */
const UNAVAILABLE_ERRNOS = new Set([25, 38, 95]);

const quotaFailure = (dir: string, operation: string, failed: Native.Failed) =>
  UNAVAILABLE_ERRNOS.has(failed.errno)
    ? QuotaUnavailable.make({
        path: dir,
        reason: `${operation}: ${Native.errnoName(failed.errno)}`,
      })
    : QuotaError.make({ path: dir, operation, errno: Native.errnoName(failed.errno) });

export const make = (native: Effect.Effect<Native.Libc, string>) => {
  const withDirectory = <A, E>(
    dir: string,
    use: (libc: Native.Libc, dirFd: Native.DirFd) => Effect.Effect<A, E>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const libc = yield* native.pipe(
          Effect.mapError((reason) => QuotaUnavailable.make({ path: dir, reason })),
        );
        const opened = libc.openDirAt(Native.AT_FDCWD, dir);
        if (!opened.ok) {
          return yield* QuotaError.make({
            path: dir,
            operation: "open",
            errno: Native.errnoName(opened.errno),
          });
        }
        const dirFd = yield* Effect.acquireRelease(Effect.succeed(opened.value), (fd) =>
          Effect.sync(() => libc.close(fd)),
        );
        const refusal = VolumeRoots.refusalOf(dir, dirFd);
        if (refusal !== undefined) {
          return yield* QuotaError.make({ path: dir, operation: "open", errno: refusal });
        }
        return yield* use(libc, dirFd);
      }),
    );

  const setVolumeQuota: HostShape["setVolumeQuota"] = (dir, quota) =>
    withDirectory(dir, (libc, fd) => {
      const assigned = libc.assignProject(fd, quota.projectId);
      if (!assigned.ok) return Effect.fail(quotaFailure(dir, "FS_IOC_FSSETXATTR", assigned));
      const limited = libc.setProjectQuota(fd, quota.projectId, quota);
      return limited.ok ? Effect.void : Effect.fail(quotaFailure(dir, "quotactl_fd", limited));
    });

  const getVolumeQuotaUsage: HostShape["getVolumeQuotaUsage"] = (dir, projectId) =>
    withDirectory(dir, (libc, fd) => {
      const usage = libc.getProjectQuota(fd, projectId);
      return usage.ok
        ? Effect.succeed(usage.value)
        : Effect.fail(quotaFailure(dir, "quotactl_fd", usage));
    });

  const getVolumeProject: HostShape["getVolumeProject"] = (dir) =>
    withDirectory(dir, (libc, fd) => {
      const attr = libc.getProjectAttr(fd);
      return attr.ok
        ? Effect.succeed(attr.value)
        : Effect.fail(quotaFailure(dir, "FS_IOC_FSGETXATTR", attr));
    });

  return {
    setVolumeQuota,
    getVolumeQuotaUsage,
    getVolumeProject,
  } satisfies Pick<HostShape, "setVolumeQuota" | "getVolumeQuotaUsage" | "getVolumeProject">;
};
