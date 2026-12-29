import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import type { Lsm } from "../../host/HostResults.ts";
import { EngineError } from "../EngineErrors.ts";

export const PROFILE = "alloco-default";
const OPERATION = "load the AppArmor profile";
const ENABLED = "/sys/module/apparmor/parameters/enabled";
/** Only there while securityfs is mounted. runc confines nothing without it. */
const SECURITYFS = "/sys/kernel/security/apparmor";
const ABI = "/etc/apparmor.d/abi/3.0";

/** moby/profiles `apparmor/template.go` (Apache-2.0), under alloco's name. */
const profileText = (options: { readonly abi: boolean }) => `${
  options.abi ? "abi <abi/3.0>,\n" : ""
}#include <tunables/global>

profile "${PROFILE}" flags=(attach_disconnected,mediate_deleted) {
  #include <abstractions/base>

  network,
  deny network ax25,
  deny network ipx,
  deny network appletalk,
  deny network netrom,
  deny network rose,
  deny network econet,
  deny network atmsvc,
  deny network irda,
  deny network wanpipe,
  deny network isdn,
  deny network caif,
  deny network alg,
  deny network vsock,
  capability,
  file,
  umount,

  deny @{PROC}/* w,
  deny @{PROC}/{[^1-9/],[^1-9/][^0-9/],[^1-9s/][^0-9y/][^0-9s/],[^1-9/][^0-9/][^0-9/][^0-9/]*}/** w,
  deny @{PROC}/sys/[^k]** w,
  deny @{PROC}/sys/kernel/{?,??,[^s][^h][^m]**} w,
  deny @{PROC}/sysrq-trigger rwklx,
  deny @{PROC}/kcore rwklx,

  deny mount,

  deny /sys/[^f]*/** wklx,
  deny /sys/f[^s]*/** wklx,
  deny /sys/fs/[^c]*/** wklx,
  deny /sys/fs/c[^g]*/** wklx,
  deny /sys/fs/cg[^r]*/** wklx,
  deny /sys/firmware/** rwklx,
  deny /sys/devices/virtual/powercap/** rwklx,
  deny /sys/kernel/security/** rwklx,

  signal (receive) peer=unconfined,
  signal (receive) peer=runc,
  signal (receive) peer=crun,
  signal (send,receive) peer="${PROFILE}",
  signal (send,receive) peer="${PROFILE}//&unconfined",
  ptrace (trace,tracedby,read,readby) peer="${PROFILE}",
  ptrace (trace,tracedby,read,readby) peer="${PROFILE}//&unconfined",
}
`;

export const load: Effect.Effect<
  Lsm,
  EngineError,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const enabled = yield* fs.readFileString(ENABLED).pipe(Effect.orElseSucceed(() => "N"));
  if (Str.trim(enabled) !== "Y" || !(yield* fs.exists(SECURITYFS))) return "none" as const;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const text = profileText({ abi: yield* fs.exists(ABI) });
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make("apparmor_parser", ["-Kr"], {
      stdin: Stream.make(text).pipe(Stream.encodeText),
      stdout: "ignore",
      stderr: "inherit",
    }),
  );
  return exitCode === 0
    ? ("apparmor" as const)
    : yield* EngineError.make({
        operation: OPERATION,
        detail: `apparmor_parser exited with ${exitCode}. Read its message above.`,
      });
}).pipe(
  Effect.catchTags({
    PlatformError: (error) =>
      Effect.fail(EngineError.make({ operation: OPERATION, detail: error.message })),
  }),
  Effect.withSpan("AppArmor.load"),
);
