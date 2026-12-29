import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { readGitVersion } from "./GitVersion.ts";

it("numbers a release from its commit's UTC month and the nearest tag", () => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-ver-"));
  const git = (args: ReadonlyArray<string>, date?: string) => {
    const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
    const result = NodeChildProcess.spawnSync("git", [...identity, ...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        // A developer's own git settings (signed tags, hooks, templates) stay out of the test repository.
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        ...(date === undefined ? {} : { GIT_COMMITTER_DATE: date }),
      },
    });
    assert.strictEqual(result.status, 0, result.stderr);
  };
  const commit = (date: string) => git(["commit", "--allow-empty", "-q", "-m", "change"], date);
  const version = (release: boolean) => readGitVersion({ cwd, release });
  try {
    git(["init", "-q"]);
    assert.throws(() => version(true), /Git commit/u);
    assert.strictEqual(version(false), "0.0.0-dev");
    commit("2026-12-07T03:00:00Z");
    assert.strictEqual(version(false), "2026.12.0-dev");
    git(["tag", "v2026.12.0"]);
    assert.strictEqual(version(false), "2026.12.0");
    commit("2026-12-31T23:59:59Z");
    assert.strictEqual(version(true), "2026.12.1");
    // A commit dated before the tag still advances the build.
    commit("2026-11-30T23:59:59Z");
    assert.strictEqual(version(true), "2026.12.1");
    commit("2027-01-01T00:00:00Z");
    assert.strictEqual(version(true), "2027.1.0");
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
});

it("accepts only unpadded CalVer release tags", () => {
  assert.strictEqual(readGitVersion({ release: true, tag: "v2026.12.42" }), "2026.12.42");
  for (const tag of ["2026.1.0", "v1.2.3", "v2026.04.0", "v2026.13.0", "v2026.1.0-dev"]) {
    assert.throws(() => readGitVersion({ release: true, tag }), /not a valid/u, tag);
  }
});
