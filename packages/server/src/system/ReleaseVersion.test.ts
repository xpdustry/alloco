import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  computeReleaseVersion,
  parseGitDescribe,
  parseVersion,
  readGitVersion,
} from "./ReleaseVersion.ts";

const utc = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe("ReleaseVersion", () => {
  it("reads a development build and the distance from a release tag", () => {
    assert.deepStrictEqual(parseVersion("2026.12.123-dev"), {
      year: 2026,
      month: 12,
      build: 123,
      dev: true,
    });
    assert.deepStrictEqual(parseGitDescribe("v2026.12.0-42-g1234abcd\n"), {
      tag: "v2026.12.0",
      distance: 42,
    });
    assert.isUndefined(parseGitDescribe("v2026.12.0-1-ga-dirty"));
  });

  it("calculates automatic CalVer from HEAD's fixed UTC commit timestamp", () => {
    const dec = utc("2026-12-07T03:00:00Z");
    const jan = utc("2027-01-01T00:00:00Z");

    for (const [committedAtSeconds, nearestTag, release, expected] of [
      [dec, null, true, "2026.12.0"],
      [dec, null, false, "2026.12.0-dev"],
      [dec, { tag: "v2026.12.0", distance: 0 }, false, "2026.12.0"],
      [dec, { tag: "v2026.12.0", distance: 3 }, true, "2026.12.1"],
      // A commit dated before the tag still advances the build.
      [utc("2026-11-30T23:59:59Z"), { tag: "v2026.12.2", distance: 1 }, true, "2026.12.3"],
      [jan, { tag: "v2026.12.3", distance: 2 }, true, "2027.1.0"],
    ] as const) {
      assert.strictEqual(
        computeReleaseVersion({ committedAtSeconds, nearestTag, release }),
        expected,
        nearestTag?.tag,
      );
    }
  });

  it("accepts only unpadded CalVer release tags", () => {
    const version = (explicitTag: string) =>
      computeReleaseVersion({
        committedAtSeconds: utc("2026-12-07T03:00:00Z"),
        nearestTag: null,
        explicitTag,
        release: true,
      });
    assert.strictEqual(version("v2026.12.42"), "2026.12.42");
    assert.strictEqual(version(""), "2026.12.0");
    for (const tag of [
      "2026.1.0",
      "v0.0.0",
      "v1.2.3",
      "v2026.0.0",
      "v2026.04.0",
      "v2026.13.0",
      "v2026.1.01",
      "v2026.1.0-dev",
      "v2026.1.0-rc.1",
      "v2026.1.0+build",
    ]) {
      assert.throws(() => version(tag), /not a valid/u, tag);
    }
  });

  it("reads HEAD's fixed commit timestamp and tags from a real git repository", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-ver-"));
    const git = (args: ReadonlyArray<string>, date?: string) => {
      const result = NodeChildProcess.spawnSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          // A developer's own git settings (signed tags, hooks, templates) stay out of the test repository.
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
        },
      });
      assert.strictEqual(result.status, 0, result.stderr);
    };
    try {
      git(["init", "-q"]);
      const version = (release: boolean) => readGitVersion({ cwd: dir, release });
      assert.throws(() => version(true), /Git commit/u);
      assert.strictEqual(version(false), "0.0.0-dev");
      git(["commit", "--allow-empty", "-q", "-m", "first"], "2026-12-07T00:00:00Z");
      assert.strictEqual(version(false), "2026.12.0-dev");
      git(["tag", "v2026.12.0"]);
      assert.strictEqual(version(false), "2026.12.0");
      git(["commit", "--allow-empty", "-q", "-m", "second"], "2026-12-31T23:59:59Z");
      assert.strictEqual(version(true), "2026.12.1");
      assert.strictEqual(
        readGitVersion({ cwd: dir, release: true, timestampSeconds: utc("2027-01-01T00:00:00Z") }),
        "2027.1.0",
      );
      assert.strictEqual(
        readGitVersion({ cwd: dir, release: true, explicitTag: "v2025.9.4" }),
        "2025.9.4",
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
