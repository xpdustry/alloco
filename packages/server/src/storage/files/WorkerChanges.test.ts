import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type * as Journal from "#ops/Journal.ts";
import { runJob } from "#worker/contained/TestTrees.ts";

import { FilesOverDiskLimit } from "../Errors.ts";
import { archiveRefusal, finishedState, helperVerdict, inContainer } from "./WorkerChanges.ts";
import { HELPER_STEP, HelperResult } from "./WorkerSteps.ts";

/** A helper operation as the journal has it once it stopped, its one step holding `state`. */
const helperRun = (
  id: Ids.OperationId,
  ended: Pick<Journal.OperationRecord, "state" | "error">,
  state: unknown,
): Journal.OperationRecord => ({
  id,
  kind: "files.helper",
  actor: "system",
  requestId: null,
  scope: "node",
  input: {},
  requiredChecks: [],
  createdAt: 0,
  finishedAt: 1,
  ...ended,
  steps: [
    {
      idx: 0,
      tag: HELPER_STEP,
      state: ended.state === "done" ? "done" : "needs_attention",
      checkpoint: { input: {}, state },
      writers: [],
      attempts: 1,
      deadlineAt: null,
      startedAt: 0,
      finishedAt: 1,
    },
  ],
});

/**
 * Runs the rename job as its worker does, in a fresh volume holding `setup`, and what the server
 * makes of how it ended.
 */
const renameIn = Effect.fn("renameIn")(function* (
  setup: (dir: string) => void,
  from: string,
  to: string,
) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-rename-"));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  setup(dir);
  const ran = yield* Effect.promise(() => runJob("rename", { volume: dir, from, to, exclude: [] }));
  const verdict = yield* Effect.match(
    helperVerdict(
      { exitCode: ran.code, output: `said for people\n${ran.line}\n` },
      { path: `/data/${from}`, target: `/data/${to}`, mount: "/data" },
    ),
    { onSuccess: () => "renamed", onFailure: (error) => error._tag },
  );
  const tree = Object.fromEntries(
    NodeFS.readdirSync(dir).map((name) => {
      const path = NodePath.join(dir, name);
      const stat = NodeFS.lstatSync(path);
      return [
        name,
        stat.isFile() ? NodeFS.readFileSync(path, "utf8") : stat.isDirectory() ? "dir" : "link",
      ];
    }),
  );
  return { verdict, tree };
}, Effect.scoped);

describe("WorkerChanges", () => {
  it.effect(
    "renames onto a free name, and never onto anything already there, whatever the host's mv",
    () =>
      Effect.gen(function* () {
        const files = (dir: string) => {
          NodeFS.writeFileSync(NodePath.join(dir, "a"), "a");
          NodeFS.writeFileSync(NodePath.join(dir, "b"), "b");
          NodeFS.mkdirSync(NodePath.join(dir, "d"));
          NodeFS.symlinkSync("nowhere", NodePath.join(dir, "dangling"));
        };
        const kept = { a: "a", b: "b", d: "dir", dangling: "link" };
        const cases = [
          ["a", "c", "renamed", { b: "b", c: "a", d: "dir", dangling: "link" }],
          ["a", "b", "Conflict", kept],
          ["a", "d", "Conflict", kept],
          ["a", "dangling", "Conflict", kept],
          ["gone", "c", "FilesNotFound", kept],
          ["d", "d/inside", "FilesPathRefused", kept],
        ] as const;
        for (const [from, to, verdict, tree] of cases) {
          const renamed = yield* renameIn(files, from, to);
          assert.deepStrictEqual(renamed, { verdict, tree }, `${from} -> ${to}`);
        }
      }),
  );

  it.effect("keeps everything a failed helper printed, its result's detail first", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip(
        helperVerdict(
          {
            exitCode: 1,
            output: 'node: warning\nalloco-result {"status":"failed","detail":"EIO on /v/x"}\n',
          },
          { path: "/data/x", target: "/data/x", mount: "/data" },
        ),
      );
      assert.deepInclude(failed, {
        _tag: "FilesHelperFailed",
        detail: "EIO on /data/x\nnode: warning",
      });
      const silent = yield* Effect.flip(
        helperVerdict(
          { exitCode: 137, output: "" },
          { path: "/data/x", target: "/data/x", mount: "/data" },
        ),
      );
      assert.deepInclude(silent, { _tag: "FilesHelperFailed", detail: "exit 137" });
    }),
  );

  it("names the helper's paths as the unit's container does", () => {
    assert.strictEqual(
      inContainer("mv: cannot stat '/v/a b': No such file or directory", "/data"),
      "mv: cannot stat '/data/a b': No such file or directory",
    );
    assert.strictEqual(
      inContainer("rm: cannot remove '/v': busy\n/v/x", "/srv"),
      "rm: cannot remove '/srv': busy\n/srv/x",
    );
    assert.strictEqual(
      inContainer("kept /var/v/x and /vault", "/data"),
      "kept /var/v/x and /vault",
    );
  });

  it.effect("turns an archive job that did not happen into the caller's answer", () =>
    Effect.gen(function* () {
      const volume = yield* Ids.make("vol");
      const paths = {
        refusedPath: "/data/world",
        archivePath: "/data/link.tar",
        landsIn: "/data",
      };
      assert.isUndefined(archiveRefusal(volume, { outcome: "ok" }, paths));
      const outcomes = [
        { outcome: "over_limit", bytesUsed: 900, incomingBytes: 200, capBytes: 1000 },
        {
          outcome: "over_limit",
          resource: "inodes",
          bytesUsed: 0,
          incomingBytes: 0,
          capBytes: 1000,
          inodesUsed: 10,
          incomingInodes: 5000,
          inodesCap: 1024,
        },
        { outcome: "refused", detail: "archive entry esc: the symlink leaves the directory" },
        { outcome: "symlinked" },
        { outcome: "exists", entries: 3 },
        { outcome: "failed", exitCode: 1, output: " out of memory\n" },
      ] as const;
      const answers = outcomes.map((outcome) => {
        const refusal = archiveRefusal(volume, outcome, paths);
        return refusal === undefined ? "done" : `${refusal._tag}: ${refusal.message}`;
      });
      assert.deepStrictEqual(answers, [
        "FilesOverDiskLimit: " +
          FilesOverDiskLimit.make({
            volumeId: volume,
            bytesUsed: 900,
            incomingBytes: 200,
            capBytes: 1000,
          }).message,
        "FilesOverDiskLimit: The volume uses 10 of 1024 entries. Adding 5000 would exceed the cap. Remove files or increase the cap.",
        "FilesPathRefused: /data/world: archive entry esc: the symlink leaves the directory",
        "FilesPathRefused: /data/link.tar: it passes through a symbolic link",
        "FilesExist: 3 entries already exist in /data.",
        "FilesHelperFailed: file helper exited with 1: out of memory",
      ]);
    }),
  );

  it.effect("tells a caller only that a helper operation has no result, never why", () =>
    Effect.gen(function* () {
      const id = yield* Ids.make("op");
      const opaque = `file helper operation ${id} has no result`;
      const unreadable = yield* Effect.flip(
        finishedState(
          helperRun(id, { state: "done", error: null }, { output: 123 }),
          0,
          HelperResult,
        ),
      );
      assert.deepInclude(unreadable, { exitCode: -1, detail: opaque });
      const died = yield* Effect.flip(
        finishedState(
          helperRun(
            id,
            { state: "needs_attention", error: "step storage.files.helper died: /srv/secret" },
            undefined,
          ),
          0,
          HelperResult,
        ),
      );
      assert.deepInclude(died, { exitCode: -1, detail: opaque });
      const read = yield* finishedState(
        helperRun(id, { state: "done", error: null }, { exitCode: 0, output: "ok" }),
        0,
        HelperResult,
      );
      assert.deepStrictEqual(read, { exitCode: 0, output: "ok" });
    }),
  );
});
