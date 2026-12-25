import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { put, type Ran, runJob, runWorker, scratch } from "./TestTrees.ts";
import { boundedDetail, MAX_DETAIL, run, verdictOf } from "./WorkerCli.ts";
import { EXIT_DISK_FULL, EXIT_FAILED, EXIT_REFUSED } from "./WorkerProtocol.ts";
import { DiskFull, Refused, Stopped } from "./WorkerRefusals.ts";

const expectRan = (ran: Ran, code: number, status: string, detail = "") => {
  assert.strictEqual(ran.code, code, ran.line);
  assert.strictEqual(ran.result["status"], status, ran.line);
  const said = ran.result["detail"];
  assert.include(typeof said === "string" ? said : "", detail, ran.line);
};

const ROOM = { bytes: 1 << 30, inodes: null, blockBytes: 4096 };

describe("Run", () => {
  it.each([
    [[], "usage"],
    [["unpack"], 'unknown job "unpack"'],
    [["backup"], "usage: alloco-worker <job> <json>"],
    [["backup", "{}", "{}"], "usage: alloco-worker <job> <json>"],
    [["probe", "{}"], "usage: alloco-worker probe"],
  ])("fails %j with its usage", async (args, detail) => {
    expectRan(await runWorker(...args), EXIT_FAILED, "failed", detail);
  });

  it("reads one job it knows whole, whitespace after it aside", async () => {
    const volume = scratch();
    const archive = NodePath.join(scratch(), "archive.tar");
    const good = JSON.stringify({
      volume,
      archive,
      exclude: [],
      leaveOut: [],
      maxBytes: null,
      snapshot: null,
    });
    expectRan(await runWorker("backup", `${good}\n `), 0, "ok");
  });

  it.each([
    ["trailing garbage", (good: string) => `${good} GARBAGE`],
    ["a second object", (good: string) => `${good}{"volume":"/etc"}`],
    ["an unknown field", (good: string) => good.replace("}", ',"follow":true}')],
    ["not JSON", () => "volume=/v"],
    ["a missing field", () => '{"volume":"/v"}'],
  ])("refuses a job argument with %s", async (_name, make) => {
    const good = JSON.stringify({
      volume: "/v",
      archive: "/a",
      exclude: [],
      leaveOut: [],
      maxBytes: null,
      snapshot: null,
    });
    expectRan(
      await runWorker("backup", make(good)),
      EXIT_FAILED,
      "failed",
      "the job is unreadable",
    );
  });

  it.each(["", "00", "zz".repeat(32)])(
    "runs no Files job without its volume's journal key (%j), touching nothing",
    async (key) => {
      const volume = scratch();
      put(volume, ".alloco-1.tmp", "half a save");
      put(volume, "f", "kept");
      let said = "";
      const job = JSON.stringify({ volume, path: "f", exclude: [] });
      const code = await run(
        ["remove", job],
        { stdout: () => undefined, stderr: (text) => (said += text) },
        key === "" ? {} : { ALLOCO_JOURNAL_KEY: key },
      );
      assert.strictEqual(code, EXIT_FAILED, said);
      assert.include(said, "ALLOCO_JOURNAL_KEY");
      assert.deepStrictEqual(NodeFS.readdirSync(volume).toSorted(), [".alloco-1.tmp", "f"]);
    },
  );

  it("bounds what a result quotes, on a character boundary", () => {
    const detail = boundedDetail(`${"é/".repeat(100_000)}x`);
    assert.isAtMost(Buffer.byteLength(detail), MAX_DETAIL);
    assert.isTrue(detail.startsWith("é/é/"));
    assert.isTrue(detail.endsWith("…"));
    assert.notInclude(detail, "�");
    assert.strictEqual(boundedDetail("short"), "short");
  });

  it("says each verdict with its exit code, and a stopped job whether it changed the volume", () => {
    assert.deepStrictEqual(verdictOf(new Refused("no")), [
      { status: "refused", detail: "no" },
      EXIT_REFUSED,
    ]);
    assert.deepStrictEqual(verdictOf(new DiskFull("pack.tar: disk quota exceeded")), [
      { status: "disk_full", detail: "pack.tar: disk quota exceeded" },
      EXIT_DISK_FULL,
    ]);
    const quota = Object.assign(new Error("EDQUOT: write"), { code: "EDQUOT" });
    assert.deepStrictEqual(verdictOf(new Stopped(quota, true)), [
      { mutated: true, status: "disk_full", detail: "EDQUOT: write" },
      EXIT_DISK_FULL,
    ]);
    assert.deepStrictEqual(verdictOf(new Stopped(new Error("boom"), false)), [
      { mutated: false, status: "failed", detail: "boom" },
      EXIT_FAILED,
    ]);
  });

  it("ends every archive job with its verdict", async () => {
    const volume = NodePath.join(scratch(), "v");
    put(volume, "world/level.dat", "level");
    const archive = NodePath.join(scratch(), "archive.tar");
    const backup = await runJob("backup", {
      volume,
      archive,
      exclude: [],
      leaveOut: [],
      maxBytes: null,
      snapshot: null,
    });
    expectRan(backup, 0, "ok");
    assert.deepStrictEqual(backup.result["skipped"], { sockets: 0, devices: 0 });
    const restore = (room: typeof ROOM) =>
      runJob("restore", {
        volume,
        archive,
        source: "backup",
        sha256: "",
        room,
        shared: null,
        exclude: [],
      });
    const check = (room: typeof ROOM) =>
      runJob("check", { volume, archive, source: "backup", sha256: "", room, exclude: [] });
    expectRan(await check(ROOM), 0, "ok");
    const tight = await check({ ...ROOM, bytes: 4096 });
    expectRan(tight, EXIT_DISK_FULL, "disk_full", "more than the 4096 bytes");
    assert.strictEqual(tight.result["mutated"], false);
    expectRan(await restore(ROOM), 0, "ok");
    const full = await restore({ ...ROOM, bytes: 4096 });
    expectRan(full, EXIT_DISK_FULL, "disk_full", "more than the 4096 bytes");
    assert.strictEqual(full.result["mutated"], false);
    assert.isDefined(full.result["footprint"]);
    expectRan(
      await runJob("extract", {
        volume,
        archive: "world/level.dat",
        into: "",
        staging: ".alloco-extract-x",
        room: ROOM,
        shared: false,
        exclude: [],
        replace: true,
      }),
      EXIT_REFUSED,
      "refused",
      "unreadable",
    );
    const compress = (format: string, maxBytes: number | null) =>
      runJob("compress", {
        volume,
        sources: ["world"],
        archive: `w.${format}`,
        format,
        maxBytes,
        exclude: [],
        replace: true,
      });
    expectRan(await compress("tar.bz2", null), EXIT_REFUSED, "refused", "not written");
    expectRan(await compress("tar", 10), EXIT_DISK_FULL, "disk_full", "past the 10 bytes");
    expectRan(
      await runJob("seed", {
        image: "/",
        path: "relative",
        volume: "/v",
        optional: false,
        room: ROOM,
        owner: { uid: 1, gid: 1 },
      }),
      EXIT_FAILED,
      "failed",
      "absolute",
    );
    assert.deepStrictEqual(NodeFS.readdirSync(volume), ["world"]);
  });

  it("prints the seccomp guard line Node › Health reads", async () => {
    const probe = await runWorker("probe");
    expectRan(probe, 0, "ok");
    assert.match(
      probe.stdout,
      /^SECCOMP_GUARD fionread=\S+ fssetxattr=\S+ setflags=\S+ setflags32=\S+ fsgetxattr=\S+ uid=\d+ caps=[0-9a-f]+ nnp=\d seccomp=\d\n$/u,
    );
    assert.notProperty(probe.result, "goVersion");
  });
});
