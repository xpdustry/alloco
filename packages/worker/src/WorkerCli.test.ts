import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { put, runJob, runWorker, scratch } from "./TestTrees.ts";
import { verdictOf } from "./WorkerCli.ts";
import { EXIT_DISK_FULL, EXIT_FAILED, EXIT_REFUSED, type WorkerResult } from "./WorkerProtocol.ts";
import { DiskFull, Refused, Stopped, StoppedOnRequest } from "./WorkerRefusals.ts";

const REMOVE = '{"volume":"/v","path":"a","exclude":[]}';

describe("Run", () => {
  it.each([
    [[], "unknown job"],
    [["unpack"], "unknown job"],
    [["remove"], "usage"],
    [["remove", REMOVE, REMOVE], "usage"],
    [["remove", `${REMOVE} GARBAGE`], "the job is unreadable"],
    [["remove", REMOVE.replace("}", ',"follow":true}')], "the job is unreadable"],
    [["remove", '{"volume":"/v"}'], "the job is unreadable"],
  ])("fails %j", async (args, detail) => {
    const ran = await runWorker(...args);
    assert.strictEqual(ran.code, EXIT_FAILED);
    assert.include(ran.line, detail);
  });

  const quota = Object.assign(new Error("EDQUOT: write"), { code: "EDQUOT" });
  const footprint = { bytes: 1, inodes: 2 };

  it.each<readonly [Error, WorkerResult, number]>([
    [new Refused("no"), { status: "refused", detail: "no" }, EXIT_REFUSED],
    [
      new Refused("there", { exists: true, entries: 2 }),
      { status: "refused", detail: "there", exists: true, entries: 2 },
      EXIT_REFUSED,
    ],
    [
      new DiskFull("full", footprint),
      { status: "disk_full", detail: "full", footprint },
      EXIT_DISK_FULL,
    ],
    [
      new Stopped(quota, true),
      { status: "disk_full", detail: "EDQUOT: write", mutated: true },
      EXIT_DISK_FULL,
    ],
    [
      new Stopped(new Error("boom"), false),
      { status: "failed", detail: "boom", mutated: false },
      EXIT_FAILED,
    ],
    [new StoppedOnRequest(), { status: "stopped" }, EXIT_FAILED],
  ])("says %s with its exit code", (error, result, code) => {
    assert.deepStrictEqual(verdictOf(error), [result, code]);
  });

  it("bounds what a result quotes", () => {
    const [result] = verdictOf(new Error("é/".repeat(100_000)));
    assert.isBelow(JSON.stringify(result).length, 4096);
  });

  it("runs a job, and says why another was refused", async () => {
    const volume = NodePath.join(scratch(), "v");
    put(volume, "text", "no archive");
    const room = { bytes: 1 << 30, inodes: null, blockBytes: 4096 };
    const refused = await runJob("extract", {
      volume,
      archive: "text",
      into: "",
      staging: ".alloco-extract-x",
      room,
      shared: false,
      exclude: [],
      replace: true,
    });
    assert.strictEqual(refused.code, EXIT_REFUSED);
    assert.include(refused.line, "unreadable");
    const removed = await runJob("remove", { volume, path: "text", exclude: [] });
    assert.deepInclude(removed, { code: 0, result: { status: "ok" } });
  });

  it("prints the seccomp guard line Node › Health reads", async () => {
    const probe = await runWorker("probe");
    assert.strictEqual(probe.code, 0, probe.line);
    assert.match(
      probe.stdout,
      /^SECCOMP_GUARD fionread=ok fssetxattr=\S+ setflags=\S+ setflags32=\S+ fsgetxattr=\S+ uid=\d+ caps=[0-9a-f]+ nnp=\d seccomp=\d\n$/u,
    );
  });
});
