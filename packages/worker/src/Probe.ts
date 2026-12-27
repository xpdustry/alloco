/** Verifies inside a worker container that seccomp blocks quota-escaping ioctls while allowing benign ones. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { STAGED_FILE } from "./FileModeBits.ts";
import { libc } from "./Libc.ts";

// Quota-mutating ioctls (must fail EPERM) plus benign positive controls (`FIONREAD`, `FS_IOC_FSGETXATTR`).
const FIONREAD = 0x54_1bn;
const CALLS = [
  ["fssetxattr", 0x40_1c_58_20n],
  ["setflags", 0x40_08_66_02n],
  ["setflags32", 0x40_04_66_02n],
  ["fsgetxattr", 0x80_1c_58_1fn],
] as const;

const statusFields = (): ReadonlyMap<string, string> =>
  new Map(
    NodeFS.readFileSync("/proc/self/status", "utf8")
      .split("\n")
      .flatMap((line) => {
        const colon = line.indexOf(":");
        return colon === -1 ? [] : [[line.slice(0, colon), line.slice(colon + 1).trim()] as const];
      }),
  );

export const probe = async (): Promise<string> => {
  const { pipe, ioctl } = libc();
  const fds = pipe();
  if (typeof fds === "number") throw new Error(`pipe: errno ${fds}`);
  const results: Array<string> = [];
  try {
    results.push(`fionread=${ioctl(fds[0], FIONREAD, Buffer.alloc(4))}`);
  } finally {
    NodeFS.closeSync(fds[0]);
    NodeFS.closeSync(fds[1]);
  }
  const path = `/tmp/alloco-probe-${NodeCrypto.randomUUID()}`;
  const scratch = NodeFS.openSync(path, "wx+", STAGED_FILE);
  try {
    NodeFS.unlinkSync(path);
    for (const [name, request] of CALLS) {
      results.push(`${name}=${ioctl(scratch, request, Buffer.alloc(32))}`);
    }
  } finally {
    NodeFS.closeSync(scratch);
  }
  const fields = statusFields();
  results.push(
    `uid=${(fields.get("Uid") ?? "").split("\t")[0] ?? ""}`,
    `caps=${fields.get("CapEff") ?? ""}`,
    `nnp=${fields.get("NoNewPrivs") ?? ""}`,
    `seccomp=${fields.get("Seccomp") ?? ""}`,
  );
  return `SECCOMP_GUARD ${results.join(" ")}`;
};
