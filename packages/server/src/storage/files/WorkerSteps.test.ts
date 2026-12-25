import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import { RESULT_PREFIX } from "@alloco/runtime/worker/AllocoWorker.ts";
import { assert, describe, it } from "@effect/vitest";

import { archiveOutcomeOf, compressionOutcomeOf, roomOf } from "./WorkerSteps.ts";

const walked = { bytesUsed: 900, inodesUsed: 10, capBytes: 1000, source: "walk" } as const;

describe("WorkerSteps", () => {
  it("gives an archive job the cap and inode cap less what stays, however usage was counted", () => {
    const capBytes = 16 * 1024 * 1024;
    const inodeCap = inodeCapOf(capBytes);
    assert.deepStrictEqual(roomOf({ ...walked, capBytes }, 0, 4096), {
      bytes: capBytes - 900,
      inodes: inodeCap - 10,
      blockBytes: 4096,
    });
    assert.strictEqual(
      roomOf({ ...walked, capBytes, source: "quota" }, 0, 4096).inodes,
      inodeCap - 10,
    );
    assert.strictEqual(roomOf(walked, 300, 4096).bytes, 400);
    assert.strictEqual(roomOf({ ...walked, bytesUsed: 1200 }, 0, 4096).bytes, 0);
    assert.strictEqual(roomOf({ ...walked, inodesUsed: inodeCap + 5 }, 0, 4096).inodes, 0);
  });

  it.each([
    ["ok", 0],
    ["ok", 137],
    ["ok", 124],
    ["stopped", 1],
    ["stopped", 137],
  ] as const)(
    "takes a compression's word that it is %s, whatever it exits with (%i)",
    (status, exitCode) => {
      assert.deepStrictEqual(
        compressionOutcomeOf(
          { exitCode, output: `${RESULT_PREFIX}{"status":"${status}"}\n` },
          walked,
          roomOf(walked, 0, 4096),
        ),
        { outcome: status },
      );
    },
  );

  it("tells a compression its deadline stopped from one a person did", () => {
    const output = `it ran late\n${RESULT_PREFIX}{"status":"stopped"}\n`;
    assert.deepStrictEqual(
      compressionOutcomeOf({ exitCode: 124, output }, walked, roomOf(walked, 0, 4096)),
      { outcome: "failed", exitCode: 124, output: "it ran late. Nothing was created." },
    );
  });

  it.each([0, 124, 137, 143])(
    "leaves open what became of a compression that ended wordless (%i)",
    (exitCode) => {
      const output = 'killed\nalloco-progress {"done":1,"total":2}\n';
      assert.deepStrictEqual(
        compressionOutcomeOf({ exitCode, output }, walked, roomOf(walked, 0, 4096)),
        { outcome: "unconfirmed", output: "killed" },
      );
    },
  );

  it("reads the worker's result line, never its exit code alone", () => {
    const room = roomOf(walked, 0, 4096);
    const line = (result: string) => `noise\n${RESULT_PREFIX}${result}\n`;
    assert.deepStrictEqual(
      archiveOutcomeOf({ exitCode: 0, output: line('{"status":"ok"}') }, walked, room),
      { outcome: "ok" },
    );
    assert.deepStrictEqual(
      archiveOutcomeOf(
        {
          exitCode: 3,
          output: line(
            '{"status":"disk_full","detail":"d","footprint":{"entries":1,"bytes":8192,"inodes":1,"contents":5000}}',
          ),
        },
        walked,
        room,
      ),
      { outcome: "over_limit", bytesUsed: 900, incomingBytes: 8192, capBytes: 1000 },
    );
    assert.deepStrictEqual(
      archiveOutcomeOf(
        { exitCode: 3, output: line('{"status":"disk_full","detail":"EDQUOT"}') },
        walked,
        room,
      ),
      { outcome: "over_limit", bytesUsed: 900, incomingBytes: 101, capBytes: 1000 },
    );
    const inodeCap = inodeCapOf(walked.capBytes);
    assert.deepStrictEqual(
      archiveOutcomeOf(
        {
          exitCode: 3,
          output: line(
            '{"status":"disk_full","detail":"too many entries","footprint":{"entries":5000,"bytes":0,"inodes":5000,"contents":0}}',
          ),
        },
        walked,
        room,
      ),
      {
        outcome: "over_limit",
        resource: "inodes",
        bytesUsed: 900,
        incomingBytes: 0,
        capBytes: 1000,
        inodesUsed: 10,
        incomingInodes: 5000,
        inodesCap: inodeCap,
      },
    );
    assert.deepStrictEqual(
      archiveOutcomeOf(
        {
          exitCode: 3,
          output: line(
            '{"status":"disk_full","detail":"EDQUOT","footprint":{"entries":1014,"bytes":0,"inodes":1014,"contents":0}}',
          ),
        },
        walked,
        room,
      ),
      {
        outcome: "over_limit",
        resource: "inodes",
        bytesUsed: 900,
        incomingBytes: 0,
        capBytes: 1000,
        inodesUsed: 10,
        incomingInodes: inodeCap - 10 + 1,
        inodesCap: inodeCap,
      },
    );
    const fullInodes = { ...walked, inodesUsed: inodeCap };
    assert.deepStrictEqual(
      archiveOutcomeOf(
        { exitCode: 3, output: line('{"status":"disk_full","detail":"EDQUOT"}') },
        fullInodes,
        roomOf(fullInodes, 0, 4096),
      ),
      {
        outcome: "over_limit",
        resource: "inodes",
        bytesUsed: 900,
        incomingBytes: 0,
        capBytes: 1000,
        inodesUsed: inodeCap,
        incomingInodes: 1,
        inodesCap: inodeCap,
      },
    );
    assert.deepStrictEqual(
      archiveOutcomeOf(
        {
          exitCode: 3,
          output: line(
            '{"status":"disk_full","detail":"EDQUOT","footprint":{"entries":0,"bytes":0,"inodes":0,"contents":0}}',
          ),
        },
        fullInodes,
        roomOf(fullInodes, 0, 4096),
      ),
      {
        outcome: "over_limit",
        resource: "inodes",
        bytesUsed: 900,
        incomingBytes: 0,
        capBytes: 1000,
        inodesUsed: inodeCap,
        incomingInodes: 1,
        inodesCap: inodeCap,
      },
    );
    assert.deepStrictEqual(
      archiveOutcomeOf(
        { exitCode: 2, output: line('{"status":"refused","detail":"a FIFO"}') },
        walked,
        room,
      ),
      { outcome: "refused", detail: "a FIFO" },
    );
    assert.deepStrictEqual(
      archiveOutcomeOf(
        { exitCode: 1, output: line('{"status":"failed","detail":"permission denied"}') },
        walked,
        room,
      ),
      { outcome: "failed", exitCode: 1, output: "permission denied" },
    );
    assert.deepStrictEqual(
      archiveOutcomeOf({ exitCode: 1, output: `${RESULT_PREFIX}{broken json\n` }, walked, room),
      { outcome: "failed", exitCode: 1, output: "archive worker failed" },
    );
    assert.deepStrictEqual(archiveOutcomeOf({ exitCode: 137, output: "killed" }, walked, room), {
      outcome: "failed",
      exitCode: 137,
      output: "killed",
    });
  });
});
