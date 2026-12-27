import * as NodeProcess from "node:process";

import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { HostFsError, fsError } from "./HostErrors.ts";
import type { HostShape } from "./HostResults.ts";
import * as Proc from "./Proc.ts";

/**
 * Debian and Ubuntu mount /run noexec, and a container's user namespace locks that flag on what it
 * binds from there. Only a mount of the host's own shows a file to containerd without the flag. It
 * is filled before it covers `$1`, whose files containers already bind. If process `$2`, alloco,
 * does not see it, it is undone: containerd would read other files than alloco writes. The covered
 * files, which can hold secrets, go last. Linux before 6.4 does not know noswap.
 */
export const MOUNT = `
next=$1.next
clean() {
  while mountpoint -q "$next"; do umount --lazy "$next" || break; done
  rmdir "$next" 2>/dev/null || true
}
clean
trap clean EXIT
mkdir -p "$next"
options=nosuid,nodev,mode=700,size=10%
mount -t tmpfs -o "$options,noswap" alloco "$next" 2>/dev/null || mount -t tmpfs -o "$options" alloco "$next"
cp -a "$1/." "$next/"
cd "$1"
mount --bind "$next" "$1"
if [ "$(stat -c %d "$1")" != "$(stat -c %d "/proc/$2/root$1")" ]; then
  umount --lazy "$1"
  echo "a mount of the host does not reach alloco. Make the mount of /run shared" >&2
  exit 1
fi
find . -mindepth 1 -delete
`;

const HOST_NAMESPACE = "/proc/1/ns/mnt";
/** Alloco's own /run does not say: runc binds it into the node's container without the host's flags. */
const HOST_MOUNTS = "/proc/1/mountinfo";

export const make = (
  fs: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): HostShape["allowPrograms"] => {
  const allowed = Effect.fnUntraced(function* (path: string) {
    const real = yield* fs.realPath(path);
    const mounts = yield* fs.readFileString(HOST_MOUNTS);
    return Proc.mountOf(Proc.mountInfo(mounts), real)?.options.includes("noexec") !== true;
  });

  const mount = Effect.fnUntraced(function* (path: string) {
    const child = yield* spawner.spawn(
      ChildProcess.make(
        "nsenter",
        [
          `--mount=${HOST_NAMESPACE}`,
          "/bin/sh",
          "-euc",
          MOUNT,
          "sh",
          path,
          String(NodeProcess.pid),
        ],
        { stdin: "ignore", stdout: "ignore" },
      ),
    );
    const [detail, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
      { concurrency: 2 },
    );
    if (code !== 0) {
      return yield* HostFsError.make({ operation: "mount", path, detail: Str.trim(detail) });
    }
  }, Effect.scoped);

  return Effect.fn("Host.allowPrograms")(
    function* (path) {
      if (!(yield* allowed(path))) yield* mount(path);
    },
    (effect, path) =>
      Effect.mapError(effect, (error) =>
        error._tag === "HostFsError" ? error : fsError("mount", path)(error),
      ),
  );
};
