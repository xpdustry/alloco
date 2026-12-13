import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { changedFiles, plan } from "./plan-ci.mjs";

await NodeTest.test("docs, panel, CLI and mixed PRs select the union of affected checks", () => {
  NodeAssert.equal(plan(["README.md"]).check_mode, "format");
  const panel = "packages/panel/src/App.tsx";
  NodeAssert.equal(plan([panel]).cli, false);
  const mixed = plan([panel, "packages/server/src/cli/api/Access.ts"]);
  NodeAssert.equal(mixed.check_mode, "full");
  NodeAssert.ok(mixed.panel_build && mixed.smoke && mixed.image_alloco && mixed.cli);
  NodeAssert.equal(mixed.root, false);
  NodeAssert.equal(plan(["docker/gateway.Dockerfile"]).docker, true);
});

await NodeTest.test("unknown, shared, empty and unreadable diffs run the full suite", () => {
  const full = plan([]);
  NodeAssert.equal(full.check_mode, "full");
  NodeAssert.ok(
    full.deep &&
      full.root &&
      full.docker &&
      full.smoke &&
      full.cli &&
      full.panel_build &&
      full.image_alloco &&
      full.image_gateway,
  );
  NodeAssert.deepEqual(plan(changedFiles("missing-commit")), full);
  for (const name of [
    "pnpm-lock.yaml",
    ".github/workflows/ci.yaml",
    "packages/contract/src/index.ts",
    "unexpected",
  ]) {
    NodeAssert.deepEqual(plan(["README.md", name]), full);
  }
});

await NodeTest.test("a rename into the panel still tests the removed shared file", (t) => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "plan-ci-"));
  t.after(() => NodeFS.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    NodeChildProcess.execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd },
    );
  git("init", "-q");
  NodeFS.writeFileSync(NodePath.join(cwd, "shared.ts"), "export {}");
  git("add", ".");
  git("commit", "-qm", "shared");
  NodeFS.mkdirSync(NodePath.join(cwd, "packages/panel"), { recursive: true });
  git("mv", "shared.ts", "packages/panel/new.ts");
  git("commit", "-qm", "move");
  NodeAssert.deepEqual(plan(changedFiles("HEAD^", cwd)), plan([]));
});
