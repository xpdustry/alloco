/** Says inside a worker container whether seccomp blocks the ioctls that escape a disk quota. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { STAGED_FILE } from "./FileModeBits.ts";
import { ioctl, pipe } from "./Libc.ts";

const FIONREAD = 0x54_1bn;
/** The first three change a quota and must fail with EPERM. The last only reads one. */
const CALLS = [
  ["fssetxattr", 0x40_1c_58_20n],
  ["setflags", 0x40_08_66_02n],
  ["setflags32", 0x40_04_66_02n],
  ["fsgetxattr", 0x80_1c_58_1fn],
] as const;

/** `ok`, or the errno. */
const outcomeOf = (fd: number, request: bigint) => {
  try {
    ioctl(fd, request, Buffer.alloc(32));
    return "ok";
  } catch (error) {
    if (error instanceof Error && "errno" in error) return String(-Number(error.errno));
    throw error;
  }
};

export const probe = (): string => {
  const [read, write] = pipe();
  const path = `/tmp/alloco-probe-${NodeCrypto.randomUUID()}`;
  const scratch = NodeFS.openSync(path, "wx+", STAGED_FILE);
  try {
    NodeFS.unlinkSync(path);
    const status = NodeFS.readFileSync("/proc/self/status", "utf8");
    const field = (name: string) => new RegExp(`^${name}:\\s*(\\S*)`, "mu").exec(status)?.[1] ?? "";
    return [
      "SECCOMP_GUARD",
      `fionread=${outcomeOf(read, FIONREAD)}`,
      ...CALLS.map(([name, request]) => `${name}=${outcomeOf(scratch, request)}`),
      `uid=${field("Uid")}`,
      `caps=${field("CapEff")}`,
      `nnp=${field("NoNewPrivs")}`,
      `seccomp=${field("Seccomp")}`,
    ].join(" ");
  } finally {
    for (const fd of [read, write, scratch]) NodeFS.closeSync(fd);
  }
};
