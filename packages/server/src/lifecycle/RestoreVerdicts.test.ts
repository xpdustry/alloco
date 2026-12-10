import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as TestAccess from "#access/TestAccess.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestStore from "#store/TestStore.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";

import { Backups } from "./Backups.ts";
import { firstRecord, onNode, ran, type Scene, server, statesOf } from "./TestBackups.ts";

/** What the restore worker says as it ends: its exit code and result line (`null`: none). */
interface Said {
  readonly exit: number;
  readonly result: AllocoWorker.Result | null;
}

const EXIT_FAILED = 1;
const KILLED = 137;
const DETAIL = "pack/big: no space left on device";

const refused = (mutated: boolean): Said => ({
  exit: AllocoWorker.EXIT_REFUSED,
  result: { status: "refused", detail: "dev: character devices are refused", mutated },
});
const diskFull = (mutated: boolean): Said => ({
  exit: AllocoWorker.EXIT_DISK_FULL,
  result: { status: "disk_full", detail: DETAIL, mutated },
});

interface Row {
  readonly said: string;
  readonly worker: Said;
  /** Whether an attempt that changed the volume ran first, retried by a person. */
  readonly retried: boolean;
  readonly ends: "failed" | "needs_attention" | "done";
  readonly error?: string;
}

/** Only a worker that says it changed nothing ends a restore without a person. */
const ROWS: ReadonlyArray<Row> = [
  { said: "refused, changing nothing", worker: refused(false), retried: false, ends: "failed" },
  {
    said: "out of room, changing nothing",
    worker: diskFull(false),
    retried: false,
    ends: "failed",
  },
  {
    said: "failed, having changed the volume",
    worker: { exit: EXIT_FAILED, result: { status: "failed", detail: "EIO", mutated: true } },
    retried: false,
    ends: "needs_attention",
  },
  {
    said: "out of room, having changed the volume",
    worker: diskFull(true),
    retried: false,
    ends: "needs_attention",
  },
  {
    said: "failed, not saying whether it changed the volume",
    worker: { exit: EXIT_FAILED, result: { status: "failed", detail: "EIO" } },
    retried: false,
    ends: "needs_attention",
  },
  {
    said: "was killed, saying nothing",
    worker: { exit: KILLED, result: null },
    retried: false,
    ends: "needs_attention",
  },
  {
    said: "refused, changing nothing, after an attempt that did",
    worker: refused(false),
    retried: true,
    ends: "needs_attention",
    error: "An earlier attempt partially overwrote the volume",
  },
  {
    said: "succeeded after an attempt that changed the volume",
    worker: { exit: 0, result: { status: "ok" } },
    retried: true,
    ends: "done",
  },
];

const ARCHIVE = new TextEncoder().encode("an archive from another host");

/** A backup alloco took of the volume, or an archive someone uploaded into it. */
const sourceOf = Effect.fn("sourceOf")(function* (scene: Scene, source: "backup" | "upload") {
  const backups = yield* Backups;
  if (source === "backup") {
    yield* ran(backups.backup(scene.admin, scene.volume.id));
    const taken = yield* firstRecord(scene.admin, scene.project.id);
    return taken.id;
  }
  const uploaded = yield* backups.upload(scene.admin, scene.volume.id, {
    declaredBytes: ARCHIVE.byteLength,
    body: Stream.make(ARCHIVE),
  });
  return uploaded.id;
});

const tell = (scene: Scene, said: Said) =>
  Effect.andThen(
    Ref.set(scene.script.restoreExit, said.exit),
    Ref.set(scene.script.restoreResult, said.result),
  );

const decodeSource = Schema.decodeUnknownEffect(Schema.Struct({ source: Schema.String }));

const CASES = ROWS.flatMap((row) =>
  (["backup", "upload"] as const).map((source) => ({ ...row, source })),
);

layer(TestStore.platform, { buildPerTest: true })("restore verdicts", (it) => {
  it.effect.each(CASES)("restoring from a $source, a worker that $said ends $ends", (row) =>
    onNode((scene) =>
      Effect.gen(function* () {
        const game = yield* server(scene, "paper", "game");
        const backups = yield* Backups;
        const operationRunner = yield* OperationRunner;
        const from = yield* sourceOf(scene, row.source);
        const expiry = yield* TestAccess.select`SELECT expires_at FROM backup WHERE id = ${from}`;
        if (row.retried) yield* tell(scene, diskFull(true));
        else yield* tell(scene, row.worker);
        let restore = yield* ran(backups.restore(scene.admin, from, { keepStopped: false }));
        if (row.retried) {
          assert.strictEqual(restore.state, "needs_attention", restore.error ?? "");
          yield* tell(scene, row.worker);
          yield* operationRunner.recover(scene.admin, restore.id, "retry");
          restore = yield* operationRunner.awaitOperation(restore.id);
        }
        assert.strictEqual(restore.state, row.ends, restore.error ?? "");
        if (row.error !== undefined) assert.include(restore.error ?? "", row.error);
        const done = row.ends === "done";
        const changed = row.ends === "needs_attention";
        const states = yield* statesOf([game]);
        assert.deepStrictEqual(states, [changed ? "exited" : "running"]);
        const pinned =
          yield* TestAccess.select`SELECT restore_safety_id IS NOT NULL FROM volume WHERE id = ${scene.volume.id}`;
        assert.deepStrictEqual(pinned, [[changed ? 1 : 0]], "the safety backup is pinned");
        const jobs = yield* Ref.get(scene.script.restoreJobs);
        const sources = yield* Effect.forEach(jobs, (job) => Effect.orDie(decodeSource(job)), {
          concurrency: 1,
        });
        assert.lengthOf(sources, row.retried ? 2 : 1);
        for (const job of sources) assert.strictEqual(job.source, row.source);
        if (row.source === "upload") {
          const now = yield* Clock.currentTimeMillis;
          const after = yield* TestAccess.select`SELECT expires_at FROM backup WHERE id = ${from}`;
          if (done) assert.isAtMost(Number(after[0]?.[0]), now, "a restored upload expires");
          else assert.deepStrictEqual(after, expiry, "a failed restore keeps its upload");
        }
      }),
    ),
  );

  it.effect("ends a restore whose archive its check refuses before any server stops", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const game = yield* server(scene, "paper", "game");
        const backups = yield* Backups;
        const from = yield* sourceOf(scene, "upload");
        const before = yield* TestAccess.select`SELECT id FROM backup ORDER BY id`;
        yield* Ref.set(scene.script.checkExit, AllocoWorker.EXIT_REFUSED);
        yield* Ref.set(scene.script.checkResult, {
          status: "refused",
          detail: "config/motd.txt/sub: it lies below config/motd.txt, a file alloco manages",
          mutated: false,
        });
        const restore = yield* ran(backups.restore(scene.admin, from, { keepStopped: false }));
        assert.strictEqual(restore.state, "failed");
        assert.include(restore.error ?? "", "it lies below config/motd.txt");
        assert.include(restore.error ?? "", "nothing was changed");
        const steps = restore.steps.map((step) => step.state);
        assert.deepStrictEqual(steps.slice(0, 2), ["failed", "cancelled"], "nothing stopped");
        const after = yield* TestAccess.select`SELECT id FROM backup ORDER BY id`;
        assert.deepStrictEqual(after, before, "no safety backup was taken");
        const restores = yield* Ref.get(scene.script.restores);
        assert.strictEqual(restores, 0);
        const states = yield* statesOf([game]);
        assert.deepStrictEqual(states, ["running"]);
      }),
    ),
  );
});
