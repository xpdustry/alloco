/**
 * Kills, stops or fills the disk of a node at each engine, host, store and commit call of a backup
 * or restore, boots it again on what is left, and checks that the operation ends as it would have.
 */
import { Ids } from "@alloco/contract";
import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { volumeLock } from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestCrash from "#ops/TestCrash.ts";
import * as TestOps from "#ops/TestOps.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import * as TestStore from "#store/TestStore.ts";
import * as ConsoleAttach from "#units/ConsoleAttach.ts";
import { EngineWatcher } from "#units/EngineWatcher.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import { expectValue } from "#units/TestLifecycle.ts";

import { Backups } from "./Backups.ts";
import * as BackupScratch from "./BackupScratch.ts";
import { STEPS } from "./BackupStepStates.ts";
import { PART_BYTES } from "./store/S3Store.ts";
import * as TestS3 from "./store/TestS3.ts";
import * as TestBackups from "./TestBackups.ts";

/** Two parts, so an off-site backup is a multipart upload. The fakes never unpack it. */
const TWO_PARTS = new Uint8Array(PART_BYTES + 1000).fill(7);

type Scenario = "backup" | "snapshot" | "offsite" | "import" | "importRefused";

const isImport = (scenario: Scenario) => scenario === "import" || scenario === "importRefused";

/**
 * At a call, the node dies and does nothing more, or is stopped as `alloco node stop` does, or its
 * disk is full from there on until it is stopped a minute later.
 */
type Fate = "dies" | "stops" | "fills";

const makeNode = Effect.fn("makeNode")(function* (scenario: Scenario) {
  const dirs = yield* TestBackups.makeDirs;
  const script = yield* TestBackups.makeScript;
  const outside = yield* Layer.build(TestBackups.outsideOf(script));
  const bucket = scenario === "offsite" ? yield* TestS3.stubServer : undefined;
  const archive = bucket === undefined ? TestBackups.VOLUME_ARCHIVE : TWO_PARTS;
  yield* Ref.set(script.archive, archive);
  if (scenario === "snapshot" || scenario === "offsite") {
    yield* Ref.set(script.copyResult, { status: "ok", snapshotted: true });
  }
  if (scenario === "importRefused") {
    yield* Ref.set(script.restoreExit, AllocoWorker.EXIT_REFUSED);
    yield* Ref.set(script.restoreResult, {
      status: "refused",
      detail: "dev: character devices are refused",
      mutated: false,
    });
  }
  /** The states of servers a copy or restore ran beside, that it must never see. */
  const unsafe: Array<string> = [];
  const quiet = Effect.fn("quiet")(function* (during: string, allowed: ReadonlyArray<string>) {
    const watched = yield* Ref.get(script.watched);
    const states = yield* TestBackups.statesOf(watched);
    const others = Arr.filter(states, (state) => !allowed.includes(state));
    unsafe.push(...Arr.map(others, (state) => `${state} during a ${during}`));
  }, Effect.provideContext(outside));
  yield* Ref.set(script.duringCopy, () => quiet("copy", ["exited", "paused", "none"]));
  yield* Ref.set(script.duringRestore, quiet("restore", ["exited", "none"]));
  return { dirs, script, outside, bucket, archive, unsafe };
});

type Node = Effect.Success<ReturnType<typeof makeNode>>;

/** The engine as `node` calls it; its games do what their console is told. */
const engineOf = (node: Node, crash: TestCrash.Crash, watching: Deferred.Deferred<void>) => {
  const engine = Context.get(node.outside, Engine);
  const control = Context.get(node.outside, FakeEngineControl);
  const obey = (id: ContainerId, bytes: Uint8Array) => {
    const line = new TextDecoder().decode(bytes);
    if (line === "exit\n") return control.exit(id, { exitCode: 0 });
    if (line !== "save alloco\n") return Effect.void;
    const chunk = new TextEncoder().encode("Saved to world\n");
    return control.writeOutput(id, { stream: "stdout", chunk });
  };
  // Reads leave nothing half done, and the node attaches on its own time: neither is counted.
  const { inspectContainer, listContainers, waitContainer } = engine;
  return Engine.of({
    ...crash.wrap("engine", engine),
    inspectContainer,
    listContainers,
    waitContainer,
    attach: (id) =>
      Effect.map(engine.attach(id), (session) => ({
        ...session,
        write: (bytes) => Effect.tap(session.write(bytes), () => obey(id, bytes)),
      })),
    events: (filters) =>
      Effect.tap(engine.events(filters), () => Deferred.succeed(watching, undefined)),
  });
};

/** Boots `node`, and runs `body` once it has recovered and hears the engine. */
const run = Effect.fn("run")(function* <A, E, R>(
  node: Node,
  crash: TestCrash.Crash,
  body: Effect.Effect<A, E, R>,
) {
  const watching = yield* Deferred.make<void>();
  const outside = node.outside.pipe(
    Context.add(Host, crash.wrap("host", Context.get(node.outside, Host))),
    Context.add(Engine, engineOf(node, crash, watching)),
  );
  const booted = TestBackups.nodeOf(
    node.dirs,
    {
      store: (store) => crash.wrap("store", store),
      commits: (commits) => crash.wrap("commit", commits),
    },
    Layer.succeedContext(outside),
  );
  return yield* Effect.gen(function* () {
    yield* Effect.flatMap(EngineWatcher, (watcher) => watcher.onEngineBack);
    yield* Deferred.await(watching);
    yield* TestLifecycle.recorded;
    return yield* body;
  }).pipe(
    TestStore.boot(
      ConsoleAttach.layerWith({ recheckEvery: null }).pipe(Layer.provideMerge(booted)),
    ),
    Effect.orDie,
  );
});

const arrange = Effect.fn("arrange")(function* (node: Node) {
  yield* TestBackups.addImages;
  const scene = yield* TestBackups.arrange(node.dirs, node.script);
  const recipeRevision = yield* TestLifecycle.recipeRevision();
  const game = yield* TestBackups.server(scene, "paper", "game", { recipeRevision });
  const servers = [game, yield* TestBackups.server(scene, "web", "app")];
  yield* Effect.forEach(servers, TestLifecycle.started, { concurrency: 1 });
  yield* TestLifecycle.consoleAttached(game);
  yield* Ref.set(node.script.watched, servers);
  if (node.bucket !== undefined) yield* TestBackups.keepIn(scene, node.bucket, 100);
  return { ...scene, game, servers, budget: yield* TestOps.budgetHolds };
});

type Scene = Effect.Success<ReturnType<typeof arrange>>;

/** Runs the scenario's operation until it ends or waits on a person. */
const operate = Effect.fn("operate")(function* (scenario: Scenario, { admin, volume }: Scene) {
  const backups = yield* Backups;
  // A volume keeps fewer manual backups than a sweep takes.
  if (!isImport(scenario)) return yield* TestBackups.ran(backups.scheduled(volume.id));
  const uploaded = yield* backups.upload(admin, volume.id, {
    declaredBytes: TestBackups.VOLUME_ARCHIVE.byteLength,
    body: Stream.make(TestBackups.VOLUME_ARCHIVE),
  });
  return yield* TestBackups.ran(backups.restore(admin, uploaded.id, { keepStopped: false }));
});

const operations = TestAccess.select`
  SELECT id FROM operation WHERE kind IN ('volume.backup', 'volume.restore') ORDER BY rowid
`.pipe(Effect.map(Arr.map(([id]) => Ids.OperationId.make(String(id)))));

/** After a crash: the write marker, the pin, the lock and the journal say the same. */
const marked = ({ volume }: Scene) =>
  TestAccess.select`
    SELECT id, interrupted_write, restore_safety_id FROM volume
    WHERE id = ${volume.id} AND (
      interrupted_write ->> '$.operation' IS NOT (
        SELECT operation_id FROM operation_step
        WHERE tag = ${STEPS.replace} AND checkpoint_json ->> '$.state.phase' = 'writing'
      )
      OR (interrupted_write IS NULL) != (restore_safety_id IS NULL)
      OR (interrupted_write IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM operation_lock WHERE resource_key = ${volumeLock(volume.id)}
          AND operation_id = volume.interrupted_write ->> '$.operation'
      ))
    )
  `.pipe((rows) => expectValue(rows, []));

/** Everything is as `count` runs of the scenario leave it, however often the node ended in one. */
const converged = Effect.fn("converged")(function* (
  scenario: Scenario,
  scene: Scene,
  node: Node,
  count: number,
) {
  yield* expectValue(TestAccess.select`SELECT resource_key FROM operation_lock`, []);
  yield* expectValue(TestOps.budgetHolds, scene.budget);
  yield* expectValue(TestBackups.statesOf(scene.servers), ["running", "running"]);
  const control = yield* FakeEngineControl;
  const created = yield* control.created;
  const live = yield* TestWorker.live;
  const workers = Arr.filter(
    created,
    ({ id, resolved }) => resolved.labels[Label.kind] === "helper" && live.includes(id),
  );
  assert.deepStrictEqual(workers, []);
  // A crash during an upload leaves another to send, so those are not counted.
  const importing = isImport(scenario);
  const kind = importing ? "safety" : "scheduled";
  const rows = yield* TestAccess.select`
    SELECT kind, state, object_key FROM backup WHERE kind != 'uploaded' ORDER BY seq
  `;
  assert.deepStrictEqual(
    Arr.map(rows, ([made, state]) => [made, state]),
    Arr.replicate([kind, "done"], count),
  );
  const fs = yield* FileSystem.FileSystem;
  const latest = String(rows.at(-1)?.[2]);
  const stored =
    node.bucket === undefined
      ? yield* fs.readFile(`${node.dirs.backupsDir}/${latest}`)
      : (node.bucket.objects.get(`node-a/${latest}`) ?? new Uint8Array());
  assert.strictEqual(sha256Hex(stored), sha256Hex(node.archive));
  assert.deepStrictEqual([...(node.bucket?.uploads.keys() ?? [])], []);
  if (importing) {
    const now = yield* Clock.currentTimeMillis;
    yield* expectValue(
      TestAccess.select`
        SELECT id FROM backup WHERE kind = 'uploaded' AND (state != 'done' OR ${scenario === "import" ? 1 : 0} AND expires_at > ${now})
      `,
      [],
      "a cut-off upload was left behind, or a restored one never expires",
    );
    yield* expectValue(Ref.get(node.script.restores), count);
  }
  if (scenario === "importRefused") {
    yield* expectValue(TestAccess.select`SELECT restore_safety_id FROM volume`, [[null]]);
    const host = yield* Host;
    const root = BackupScratch.scratchRootOf(node.dirs.volumesDir);
    const scratch = yield* host.listDir(root, "", { limit: 100 });
    assert.deepStrictEqual(scratch._tag === "listed" ? scratch.entries : [], []);
  }
  assert.deepStrictEqual(node.unsafe, [], "a copy or restore ran beside running servers");
});

/** No server is left paused once the node ended in order, or could not write for 20 seconds. */
const nonePaused = (node: Node, scene: Scene) =>
  TestBackups.statesOf(scene.servers).pipe(Effect.provideContext(node.outside), (states) =>
    expectValue(states, ["running", "running"]),
  );

const settle = Effect.replicateEffect(Effect.yieldNow, 200);

/** Submits the operation on a node that meets `fate` at `call`. */
const fated = Effect.fn("fated")(function* (
  crash: TestCrash.Crash,
  fate: Fate,
  call: number,
  node: Node,
  scene: Scene,
  operating: ReturnType<typeof operate>,
) {
  if (fate === "dies") {
    yield* crash.attempt(
      Effect.andThen(
        Effect.sync(() => crash.arm(call)),
        operating,
      ),
    );
    return assert.isTrue(crash.crashed(), `call ${call} never came`);
  }
  const reached = yield* Deferred.make<void>();
  const failpoints = yield* FailpointsControl;
  const full =
    fate === "fills" ? failpoints.arm("sqliteFull", Number.POSITIVE_INFINITY) : Effect.void;
  crash.watch(call, Effect.andThen(full, Effect.asVoid(Deferred.succeed(reached, undefined))));
  const submission = yield* Effect.forkChild(Effect.exit(operating));
  yield* Effect.raceFirst(Fiber.join(submission), Deferred.await(reached));
  assert.isTrue(Deferred.isDoneUnsafe(reached), `call ${call} never came`);
  if (fate === "stops") return;
  yield* settle;
  yield* TestClock.adjust("20 seconds");
  yield* settle;
  yield* nonePaused(node, scene);
});

const sweep = Effect.fn("TestBackupCrash.sweep")(function* (scenario: Scenario, fate: Fate) {
  const node = yield* makeNode(scenario);
  const ends = scenario === "importRefused" ? "failed" : "done";
  const scene = yield* run(node, TestCrash.make(), arrange(node));
  const counted = Effect.fn("counted")(function* () {
    const crash = TestCrash.make();
    const body = Effect.gen(function* () {
      yield* TestLifecycle.consoleAttached(scene.game);
      crash.arm(undefined);
      const clean = yield* operate(scenario, scene);
      assert.strictEqual(clean.state, ends, clean.error ?? "");
    });
    yield* run(node, crash, body);
    return crash.calls();
  });
  // The first also makes what later ones find there, such as the volume's folder of archives.
  yield* counted();
  const total = yield* counted();
  assert.isAbove(total, 40);

  let known: ReadonlyArray<Ids.OperationId> = [];
  /** The operation the last crash cut short, or a new one if it came before that was recorded. */
  const recovered = Effect.gen(function* () {
    yield* marked(scene);
    const all = yield* operations;
    const started = Arr.findFirst(all, (id) => !known.includes(id));
    const runner = yield* OperationRunner;
    const operation = Option.isSome(started)
      ? yield* runner.awaitOperation(started.value)
      : yield* operate(scenario, scene);
    assert.strictEqual(operation.state, ends, operation.error ?? "");
  });
  for (let call = 1; call <= total + 1; call += 1) {
    const crash = TestCrash.make();
    yield* run(
      node,
      crash,
      Effect.gen(function* () {
        if (call > 1) yield* recovered;
        yield* converged(scenario, scene, node, call + 1);
        known = yield* operations;
        if (call > total) return;
        yield* TestLifecycle.consoleAttached(scene.game);
        yield* fated(crash, fate, call, node, scene, operate(scenario, scene));
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.die(
          `${scenario}, ${fate} at ${call - 1} or ${call} of ${total}: ${Cause.pretty(cause)}`,
        ),
      ),
    );
    if (fate === "dies" || call > total) continue;
    yield* nonePaused(node, scene);
    yield* settle;
    // A worker the stopped node left reads on beside running servers: its copy is never used.
    node.unsafe.length = 0;
  }
});

/** Under CPU contention a sweep of about 100 boots can take over a minute. */
const SWEEP_BUDGET = 240_000;

export const suite = (sweeps: ReadonlyArray<readonly [Scenario, Fate]>) =>
  layer(TestStore.platform)("crash sweep", (it) => {
    it.effect.each(sweeps)(
      "a %s ends as it would have where the node %s at any one call",
      ([scenario, fate]) => sweep(scenario, fate),
      SWEEP_BUDGET,
    );
  });
