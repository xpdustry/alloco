import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { compareVersions } from "./Releases.ts";
import {
  computeReleaseVersion,
  parseGitDescribe,
  parseVersion,
  parseVersionTag,
  readGitVersion,
} from "./ReleaseVersion.ts";

const utc = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe("ReleaseVersion", () => {
  it("accepts SemVer and unpadded CalVer, and rejects leading zeros", () => {
    assert.deepStrictEqual(parseVersion("0.1.0"), {
      major: 0,
      minor: 1,
      patch: 0,
      prerelease: undefined,
      raw: "0.1.0",
    });
    assert.deepStrictEqual(parseVersion("2026.12.0"), {
      major: 2026,
      minor: 12,
      patch: 0,
      prerelease: undefined,
      raw: "2026.12.0",
    });
    assert.deepStrictEqual(parseVersionTag("v1.2.3-rc.1"), {
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: "rc.1",
      raw: "1.2.3-rc.1",
    });
    assert.isUndefined(parseVersion("2026.04.0"));
    assert.isUndefined(parseVersion("01.0.0"));
    assert.isUndefined(parseVersionTag("2026.12.0"));
    assert.isUndefined(parseVersion("1.2"));
  });

  it("parses git describe --long output for SemVer, prerelease, and CalVer tags", () => {
    assert.deepStrictEqual(parseGitDescribe("v2026.12.0-0-g1234abcd\n"), {
      tag: "v2026.12.0",
      distance: 0,
    });
    assert.deepStrictEqual(parseGitDescribe("v1.0.0-rc.1-4-gdeadbeef"), {
      tag: "v1.0.0-rc.1",
      distance: 4,
    });
    assert.isUndefined(parseGitDescribe("not-a-tag"));
  });

  it("calculates automatic CalVer from HEAD's fixed UTC commit timestamp", () => {
    const dec = utc("2026-12-07T03:00:00Z");
    const jan = utc("2027-01-01T00:00:00Z");

    assert.strictEqual(
      computeReleaseVersion({ committedAtSeconds: dec, nearestTag: null, release: true }),
      "2026.12.0",
    );
    assert.strictEqual(
      computeReleaseVersion({ committedAtSeconds: dec, nearestTag: null, release: false }),
      "2026.12.0-dev",
    );
    // Exact tagged commit stays exact even when release is false.
    assert.strictEqual(
      computeReleaseVersion({
        committedAtSeconds: dec,
        nearestTag: { tag: "v2026.12.0", distance: 0 },
        release: false,
      }),
      "2026.12.0",
    );
    // Same month increments the build counter.
    assert.strictEqual(
      computeReleaseVersion({
        committedAtSeconds: dec,
        nearestTag: { tag: "v2026.12.0", distance: 3 },
        release: true,
      }),
      "2026.12.1",
    );
    // Earlier commit timestamp than the latest tag's month stays monotonic.
    assert.strictEqual(
      computeReleaseVersion({
        committedAtSeconds: utc("2026-11-30T23:59:59Z"),
        nearestTag: { tag: "v2026.12.2", distance: 1 },
        release: true,
      }),
      "2026.12.3",
    );
    // Newer month resets the build counter to 0.
    assert.strictEqual(
      computeReleaseVersion({
        committedAtSeconds: jan,
        nearestTag: { tag: "v2026.12.3", distance: 2 },
        release: true,
      }),
      "2027.1.0",
    );
    // Graduating a prerelease in the same month strips the prerelease instead of skipping .0.
    assert.strictEqual(
      computeReleaseVersion({
        committedAtSeconds: dec,
        nearestTag: { tag: "v2026.12.0-rc.1", distance: 1 },
        release: true,
      }),
      "2026.12.0",
    );
    // Moving from an earlier SemVer tag transitions cleanly into CalVer.
    assert.strictEqual(
      computeReleaseVersion({
        committedAtSeconds: dec,
        nearestTag: { tag: "v0.1.0", distance: 5 },
        release: true,
      }),
      "2026.12.0",
    );
  });

  it("allows explicit SemVer or CalVer tags verbatim and rejects malformed ones", () => {
    const dec = utc("2026-12-07T03:00:00Z");
    assert.strictEqual(
      computeReleaseVersion({
        committedAtSeconds: dec,
        nearestTag: null,
        explicitTag: "v0.1.0",
        release: true,
      }),
      "0.1.0",
    );
    assert.strictEqual(
      computeReleaseVersion({
        committedAtSeconds: dec,
        nearestTag: null,
        explicitTag: "v1.2.3-beta.1",
        release: true,
      }),
      "1.2.3-beta.1",
    );
    assert.throws(
      () =>
        computeReleaseVersion({
          committedAtSeconds: dec,
          nearestTag: null,
          explicitTag: "v2026.04.0",
          release: true,
        }),
      /not a valid/u,
    );
  });

  it("orders CalVer and SemVer versions monotonically in Releases.compareVersions", () => {
    assert.isBelow(compareVersions("0.1.0", "2026.12.0") ?? 0, 0);
    assert.isBelow(compareVersions("2026.9.0", "2026.12.0") ?? 0, 0);
    assert.isBelow(compareVersions("2026.12.0-rc.1", "2026.12.0") ?? 0, 0);
    assert.isBelow(compareVersions("2026.12.0", "2026.12.1") ?? 0, 0);
    assert.isBelow(compareVersions("2026.12.5", "2027.1.0") ?? 0, 0);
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
      NodeFS.writeFileSync(NodePath.join(dir, "a"), "1");
      git(["add", "a"]);
      git(["commit", "-q", "-m", "first"], "2026-12-07T00:00:00Z");
      assert.strictEqual(readGitVersion({ cwd: dir, release: true }), "2026.12.0");
      assert.strictEqual(readGitVersion({ cwd: dir, release: false }), "2026.12.0-dev");

      git(["tag", "v2026.12.0"]);
      assert.strictEqual(readGitVersion({ cwd: dir, release: true }), "2026.12.0");
      assert.strictEqual(readGitVersion({ cwd: dir, release: false }), "2026.12.0");

      NodeFS.writeFileSync(NodePath.join(dir, "a"), "2");
      git(["add", "a"]);
      git(["commit", "-q", "-m", "second"], "2026-12-31T23:59:59Z");
      assert.strictEqual(readGitVersion({ cwd: dir, release: true }), "2026.12.1");

      NodeFS.writeFileSync(NodePath.join(dir, "a"), "3");
      git(["add", "a"]);
      git(["commit", "-q", "-m", "third"], "2027-01-01T00:00:00Z");
      assert.strictEqual(readGitVersion({ cwd: dir, release: true }), "2027.1.0");
      assert.strictEqual(
        readGitVersion({ cwd: dir, release: true, explicitTag: "v0.2.0" }),
        "0.2.0",
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
