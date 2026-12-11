/**
 * An XFS filesystem with project quotas for labs that need the kernel to enforce a cap, on a loop
 * device over a sparse file, since the host's own disks may have none; skipped without `xfsprogs`.
 * Also ext4, for labs that need a filesystem that cannot clone files.
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import type { TestContext } from "vitest";

import * as Lab from "./Lab.ts";

/** An XFS filesystem of `size` (`truncate` units) mounted with project quotas for the scope. */
export const xfsWithProjectQuotas = Effect.fn("xfsWithProjectQuotas")(function* (
  ctx: TestContext,
  size = "1G",
) {
  const found = yield* Lab.hostRun("sh", ["-c", "command -v mkfs.xfs && command -v xfs_quota"]);
  if (found.code !== 0) {
    return yield* Effect.sync(() =>
      ctx.skip("needs mkfs.xfs and xfs_quota (xfsprogs) for a loop-mounted XFS with prjquota"),
    );
  }
  const base = yield* Lab.scratch("xfs-");
  const image = `${base}/volumes.img`;
  const mountPoint = `${base}/node`;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(mountPoint);
  yield* Lab.host("truncate", ["--size", size, image]);
  yield* Lab.host("mkfs.xfs", ["-q", image]);
  yield* Effect.acquireRelease(Lab.host("mount", ["-o", "loop,prjquota", image, mountPoint]), () =>
    Effect.ignore(Lab.host("umount", ["--detach-loop", mountPoint])),
  );
  return mountPoint;
});

/** An ext4 filesystem of `size` (`truncate` units) mounted for the scope; skipped without `mkfs.ext4`. */
export const ext4 = Effect.fn("ext4")(function* (ctx: TestContext, size = "1G") {
  const found = yield* Lab.hostRun("sh", ["-c", "command -v mkfs.ext4"]);
  if (found.code !== 0) {
    return yield* Effect.sync(() =>
      ctx.skip("needs mkfs.ext4 (e2fsprogs) for a loop-mounted ext4"),
    );
  }
  const base = yield* Lab.scratch("ext4-");
  const image = `${base}/volumes.img`;
  const mountPoint = `${base}/node`;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(mountPoint);
  yield* Lab.host("truncate", ["--size", size, image]);
  yield* Lab.host("mkfs.ext4", ["-q", "-F", image]);
  yield* Effect.acquireRelease(Lab.host("mount", ["-o", "loop", image, mountPoint]), () =>
    Effect.ignore(Lab.host("umount", ["--detach-loop", mountPoint])),
  );
  return mountPoint;
});

/** The kernel's own word on project `id`: blocks used and the hard limit, in bytes. */
export const xfsProject = Effect.fn("xfsProject")(function* (mountPoint: string, id: number) {
  const report = yield* Lab.host("xfs_quota", ["-x", "-c", "report -p -b -N -n", mountPoint]);
  const line = Arr.findFirst(Str.split(report, "\n"), (row) =>
    Str.startsWith(`#${id} `)(Str.trim(row)),
  );
  if (Option.isNone(line)) return yield* Effect.die(`xfs_quota reports no #${id}:\n${report}`);
  const [, used = "", , hard = ""] = Arr.filter(
    Str.split(Str.trim(line.value), /\s+/u),
    Str.isNonEmpty,
  );
  return { usedBytes: Number(used) * 1024, hardBytes: Number(hard) * 1024 };
});
