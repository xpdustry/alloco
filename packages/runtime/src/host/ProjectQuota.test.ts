import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Native from "./Native.ts";
import * as ProjectQuota from "./ProjectQuota.ts";

const ok = { ok: true, value: undefined } as const;

/** A libc whose quota calls fail with `errno`, and whose other calls succeed. */
const failingWith = (errno: number): Native.Libc => ({
  flock: () => ok,
  openDirAt: () => ({ ok: true, value: Native.AT_FDCWD }),
  mkdirAt: () => ok,
  createFileAt: () => ({ ok: true, value: 4 }),
  openFileAt: () => ({ ok: true, value: 4 }),
  renameAt: () => ok,
  linkAt: () => ok,
  unlinkAt: () => ok,
  close: () => ok,
  assignProject: () => ({ ok: false, errno }),
  getProjectAttr: () => ({ ok: false, errno }),
  setProjectQuota: () => ({ ok: false, errno }),
  getProjectQuota: () => ({ ok: false, errno }),
});

const refusal = (errno: number) =>
  Effect.flip(
    ProjectQuota.make(Effect.succeed(failingWith(errno))).setVolumeQuota("/srv/volumes/a", {
      projectId: 1000,
      bytesCap: 1024,
      inodesCap: 16,
    }),
  );

it.effect("turns only a filesystem without project quotas soft, never a refused call", () =>
  Effect.gen(function* () {
    // ENOTTY, ENOSYS, EOPNOTSUPP: the filesystem or kernel has no project quotas.
    for (const errno of [25, 38, 95]) {
      const refused = yield* refusal(errno);
      assert.strictEqual(refused._tag, "QuotaUnavailable", `errno ${errno}`);
    }
    // EPERM, ESRCH, EACCES, EINVAL: quotas exist, but this call was refused.
    for (const [errno, name] of [
      [1, "EPERM"],
      [3, "ESRCH"],
      [13, "EACCES"],
      [22, "EINVAL"],
    ] as const) {
      const refused = yield* refusal(errno);
      assert.deepInclude(refused, {
        _tag: "QuotaError",
        operation: "FS_IOC_FSSETXATTR",
        errno: name,
      });
    }
  }),
);
