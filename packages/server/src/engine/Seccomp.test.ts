import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";

import { prefixEperm } from "./Seccomp.ts";

const allowed = (name: string) =>
  Arr.some(
    prefixEperm.syscalls,
    (rule) =>
      rule.action === "SCMP_ACT_ALLOW" &&
      rule.includes?.caps === undefined &&
      (rule.args === undefined || rule.args === null) &&
      rule.names.includes(name),
  );

describe("Seccomp", () => {
  it("lets every container make the calls the contained worker makes through node:ffi", () => {
    for (const name of ["syncfs", "renameat2", "mknodat", "pipe2"]) {
      assert.isTrue(allowed(name), `${name} is allowed unconditionally`);
    }
  });

  it("strips quota changes", () => {
    assert.isFalse(allowed("quotactl"));
    assert.isFalse(allowed("quotactl_fd"));
  });
});
