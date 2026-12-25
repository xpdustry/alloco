import { describe } from "vitest";

import { noPathnameFsSecurityOps } from "./noPathnameFsSecurityOps.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noPathnameFsSecurityOps, {
  filename: "packages/runtime/src/host/LiveHost.ts",
});

describe("alloco/no-pathname-fs-security-ops", () => {
  rule.valid(
    "allows descriptor-based fchmod and fchown",
    "NodeFS.fchown(fd, uid, gid, done); NodeFS.fchmod(fd, mode, done);",
  );

  rule.valid("allows a handle's own chmod", "yield* handle.chmod(0o600);");

  rule.valid("allows other filesystem calls", "yield* fs.readDirectory(path);");

  rule.invalid("reports Node's pathname chmod", "NodeFS.chmod(path, 0o600, done);");

  rule.invalid("reports Node's promise chown", "await NodeFS.promises.lchown(path, 0, 0);");

  rule.invalid("reports the sync variants", "NodeFS.chownSync(path, 0, 0);");

  rule.invalid("reports Effect FileSystem chmod", "yield* fs.chmod(dir, 0o700);");

  rule.invalid("reports Effect FileSystem chown", "yield* fs.chown(dir, 1000, 1000);");
});
