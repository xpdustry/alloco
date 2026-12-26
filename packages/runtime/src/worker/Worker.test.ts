import { Ownership, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import { Engine } from "#engine/Engine.ts";
import { EngineConflict, EngineError, EngineNotFound } from "#engine/EngineErrors.ts";
import type { ContainerId } from "#engine/EngineTypes.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import { Label } from "#engine/Labels.ts";
import * as Masking from "#engine/Masking.ts";
import { workerMounts } from "#engine/VolumePresence.ts";

import * as WorkerRunner from "./WorkerRunner.ts";
import * as Specs from "./WorkerSpecs.ts";

const MiB = 1024 * 1024;
const encoder = new TextEncoder();
const WORKER = "alloco/alloco:1";
const OPERATION = Ids.OperationId.make("op_01jz0000000000000000000000");
const VOLUME = Ids.VolumeId.make("vol_01jz0000000000000000000000");

const request = (overrides: Partial<Specs.WorkerRequest> = {}): Specs.WorkerRequest => ({
  operationId: OPERATION,
  stepIdx: 2,
  kind: "permissions",
  image: WORKER,
  command: ["sh", "-eu", "-c", "chmod -R g+rw /v"],
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  mounts: [{ type: "volume", name: "alloco.test.vol", target: "/v" }],
  volume: VOLUME,
  ...overrides,
});

/** The engine volume every request mounts, made as preparation makes it. */
const engineVolume = Effect.flatMap(Engine, (engine) =>
  engine
    .createVolume({ name: "alloco.test.vol", kind: "volume", labels: { [Label.volume]: VOLUME } })
    .pipe(Effect.orDie),
);

const env = WorkerRunner.layer.pipe(
  Layer.provideMerge(FakeEngine.layer({ installation: "inst1" })),
);

/** Runs `test` on a fresh engine that has alloco's image. */
const onEngine = Effect.fn("onEngine")(function* <A, E, R>(test: Effect.Effect<A, E, R>) {
  const context = yield* Layer.build(env);
  return yield* Effect.provideContext(
    Effect.andThen(
      Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
        Effect.andThen(control.addImage(WORKER), engineVolume),
      ),
      test,
    ),
    context,
  );
});

const liveContainers = Effect.flatMap(Engine, (engine) => engine.listContainers());

const expect = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A) =>
  Effect.map(effect, (actual) => assert.deepStrictEqual(actual, expected));

const specOf = (input: Specs.WorkerRequest) => {
  const built = Specs.buildWorkerCreateSpec(input, "inst1");
  if (Result.isFailure(built)) throw new Error(built.failure.message);
  return built.success;
};

const reasonOf = (input: Specs.WorkerRequest) => {
  const built = Specs.buildWorkerCreateSpec(input, "inst1");
  return Result.isFailure(built) ? built.failure.reason : "built";
};

/** Runs `input` on a fiber and hands back the container once it has started. */
const started = Effect.fn("started")(function* (input: Specs.WorkerRequest) {
  const runner = yield* WorkerRunner.WorkerRunner;
  const ready = yield* Deferred.make<ContainerId>();
  const fiber = yield* Effect.forkChild(
    runner.run(input, { onStarted: (id) => Deferred.succeed(ready, id) }),
  );
  return { fiber, containerId: yield* Deferred.await(ready) };
});

const log = (text: string) => ({ stream: "stderr" as const, chunk: encoder.encode(text) });

describe("runtime/worker/Specs", () => {
  it("gives an archive job ten minutes and as long again as its bytes take at 2 MiB/s, at most six hours", () => {
    const MiB = 1024 * 1024;
    assert.strictEqual(Specs.archiveDeadlineMs(0), 10 * 60_000);
    assert.strictEqual(Specs.archiveDeadlineMs(-1), 10 * 60_000);
    assert.strictEqual(Specs.archiveDeadlineMs(2 * MiB), 10 * 60_000 + 1000);
    // The audit's honest 6 GiB bzip2, which unpacked at 11 MiB/s and met a fixed ten minutes.
    assert.isAbove(Specs.archiveDeadlineMs(6 * 1024 * MiB), (6 * 1024 * 1000) / 11);
    assert.strictEqual(Specs.archiveDeadlineMs(Number.MAX_SAFE_INTEGER), 360 * 60_000);
  });

  it("gives each kind its network, capabilities and default deadline", () => {
    assert.deepStrictEqual(Specs.KIND_DEFAULTS["hand-over"].capabilities, [
      "CHOWN",
      "DAC_READ_SEARCH",
    ]);
    assert.deepStrictEqual(Specs.KIND_DEFAULTS["backup-copy"].capabilities, ["DAC_READ_SEARCH"]);
    assert.deepStrictEqual(Specs.KIND_DEFAULTS["restore-shared"].capabilities, [
      "CHOWN",
      "DAC_OVERRIDE",
    ]);
    for (const kind of Specs.WORKER_KINDS) {
      assert.notInclude(Specs.KIND_DEFAULTS[kind].capabilities, "FOWNER");
    }
    const uncapped = Arr.filter(
      Specs.WORKER_KINDS,
      (kind) => Specs.KIND_DEFAULTS[kind].capabilities.length === 0,
    );
    assert.deepStrictEqual(Specs.KIND_DEFAULTS.seed.capabilities, ["CHOWN", "DAC_OVERRIDE"]);
    assert.isTrue(Specs.KIND_DEFAULTS.seed.root);
    assert.deepStrictEqual(uncapped, [
      "permissions",
      "install-step",
      "file-helper",
      "backup-pack",
      "restore-check",
      "restore",
      "resolve-user",
      "git-fetch",
    ]);
    assert.isTrue(Specs.KIND_DEFAULTS["resolve-user"].root);
    assert.isTrue(Specs.KIND_DEFAULTS["backup-pack"].root);
    assert.deepStrictEqual(Specs.KIND_DEFAULTS.buildkit.capabilities, ["SETUID", "SETGID"]);
    const online = Arr.filter(
      Specs.WORKER_KINDS,
      (kind) => Specs.KIND_DEFAULTS[kind].network !== "none",
    );
    assert.deepStrictEqual(online, ["install-step", "git-fetch", "buildkit"]);
    assert.deepStrictEqual(
      Arr.map(Specs.WORKER_KINDS, (kind) => Specs.KIND_DEFAULTS[kind].deadlineMs / 60_000),
      [10, 30, 30, 30, 10, 360, 360, 360, 360, 1, 360, 10, 30],
    );
    assert.deepStrictEqual(Specs.SMALL_LIMITS, {
      cpuMillis: 500,
      memoryBytes: 256 * MiB,
      pidsLimit: 512,
    });
  });

  it("clamps a borrowing worker to the lender's limits, never above its own", () => {
    const lender = { cpuMillis: 250, memoryBytes: 128 * MiB, pidsLimit: 1024 };
    assert.deepStrictEqual(Specs.clampLimits(Specs.SMALL_LIMITS, lender), {
      cpuMillis: 250,
      memoryBytes: 128 * MiB,
      pidsLimit: 512,
    });
    assert.deepStrictEqual(Specs.clampLimits(Specs.SMALL_LIMITS), Specs.SMALL_LIMITS);
    assert.deepStrictEqual(specOf(request({ lender })).resources, {
      cpuMillis: 250,
      memoryBytes: 128 * MiB,
      pidsLimit: 512,
    });
    const big = { cpuMillis: 4000, memoryBytes: 8192 * MiB, pidsLimit: 2048 };
    const install = specOf(
      request({
        kind: "install-step",
        lender: big,
        network: { mode: "bridge", network: "alloco.inst1.prj_1" },
      }),
    );
    assert.deepStrictEqual(install.resources, big);
    assert.strictEqual(install.kind, "installer");
  });

  it("names and labels the worker for its operation step, offline and non-root", () => {
    const spec = specOf(request());
    assert.strictEqual(spec.name, `alloco.inst1.${OPERATION}.2`);
    assert.strictEqual(spec.kind, "helper");
    assert.deepStrictEqual(spec.labels, {
      [Label.operation]: OPERATION,
      [Label.step]: "2",
      [Label.volume]: VOLUME,
    });
    assert.deepStrictEqual(spec.user, { uid: 1000, gid: 1000 });
    assert.deepStrictEqual(spec.network, { mode: "none" });
    assert.deepStrictEqual(spec.capAdd, []);
    const handOver = specOf(request({ kind: "hand-over", user: undefined }));
    assert.deepStrictEqual(handOver.user, { uid: 0, gid: 0 });
    assert.deepStrictEqual(handOver.capAdd, ["CHOWN", "DAC_READ_SEARCH"]);
    const restoreShared = specOf(request({ kind: "restore-shared", user: undefined }));
    assert.deepStrictEqual(restoreShared.user, { uid: 0, gid: 0 });
    assert.deepStrictEqual(restoreShared.capAdd, ["CHOWN", "DAC_OVERRIDE"]);
  });

  it("refuses what a kind never gets", () => {
    assert.strictEqual(
      reasonOf(
        request({ user: { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) } }),
      ),
      "never runs as root",
    );
    assert.strictEqual(reasonOf(request({ user: undefined })), "needs the volume owner's uid");
    assert.strictEqual(
      reasonOf(
        request({
          kind: "hand-over",
          user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
        }),
      ),
      "runs as root to hand the volume over",
    );
    assert.strictEqual(
      reasonOf(request({ network: { mode: "bridge", network: "alloco.inst1.prj_1" } })),
      "runs with network none, not bridge",
    );
    assert.strictEqual(
      reasonOf(request({ kind: "install-step" })),
      "runs with network bridge, not none",
    );
    assert.strictEqual(reasonOf(request({ mounts: [] })), "mounts nothing to work on");
    assert.strictEqual(
      reasonOf(request({ limits: { cpuMillis: 0, memoryBytes: MiB, pidsLimit: 64 } })),
      "limits must be finite positive integers",
    );
    assert.strictEqual(
      reasonOf(request({ limits: { cpuMillis: 500, memoryBytes: -1, pidsLimit: 64 } })),
      "limits must be finite positive integers",
    );
    assert.strictEqual(
      reasonOf(request({ lender: { cpuMillis: 500, memoryBytes: MiB, pidsLimit: 0 } })),
      "lender limits must be finite positive integers",
    );
  });

  it("makes a build's workers builders on the builds bridge, and lets BuildKit alone nest", () => {
    const bridge = { mode: "bridge" as const, network: "alloco.inst1.builds" };
    const buildKit = specOf(request({ kind: "buildkit", network: bridge, userNamespaces: true }));
    assert.include(buildKit, { kind: "builder", userNamespaces: true });
    assert.deepStrictEqual(buildKit.capAdd, ["SETUID", "SETGID"]);
    assert.deepStrictEqual(buildKit.network, bridge);
    const fetch = specOf(request({ kind: "git-fetch", network: bridge }));
    assert.include(fetch, { kind: "builder" });
    assert.isUndefined(fetch.userNamespaces);
    assert.deepStrictEqual(fetch.capAdd, []);
    assert.strictEqual(
      reasonOf(request({ kind: "git-fetch", network: bridge, userNamespaces: true })),
      "nests no user namespaces",
    );
    assert.strictEqual(
      reasonOf(request({ kind: "permissions", userNamespaces: true })),
      "nests no user namespaces",
    );
    assert.strictEqual(
      reasonOf(request({ kind: "buildkit" })),
      "runs with network bridge, not none",
    );
    assert.strictEqual(
      reasonOf(
        request({
          kind: "git-fetch",
          network: bridge,
          user: { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) },
        }),
      ),
      "never runs as root",
    );
  });

  const classify = (exitCode: number, logs: string) =>
    Specs.classifyFailure(exitCode, Masking.ownText(logs));

  it("tells a full disk apart from any other failed exit", () => {
    assert.isUndefined(classify(0, "No space left on device"));
    const full = classify(1, "copying\ncp: write error: No space left on device\n");
    assert.strictEqual(full?._tag, "WorkerDiskCapReached");
    assert.strictEqual(
      full?._tag === "WorkerDiskCapReached" ? full.detail : "",
      "cp: write error: No space left on device",
    );
    assert.strictEqual(classify(1, "tar: ENOSPC")?._tag, "WorkerDiskCapReached");
    assert.strictEqual(classify(1, "write: EDQUOT")?._tag, "WorkerDiskCapReached");
    assert.strictEqual(classify(1, "Disk quota exceeded")?._tag, "WorkerDiskCapReached");
    assert.strictEqual(
      classify(2, "tar: ./big.bin: Wrote only 3072 of 10240 bytes")?._tag,
      "WorkerDiskCapReached",
    );
    assert.strictEqual(classify(2, "syntax error")?._tag, "WorkerFailed");
  });

  it("takes the contained worker's own word for whether its disk was full", () => {
    const full = classify(
      3,
      'reading\nalloco-result {"status":"disk_full","detail":"a/b: disk quota exceeded"}\n',
    );
    assert.strictEqual(full?._tag, "WorkerDiskCapReached");
    assert.strictEqual(
      full?._tag === "WorkerDiskCapReached" ? full.detail : "",
      "a/b: disk quota exceeded",
    );
    const refused = classify(
      2,
      'alloco-result {"status":"refused","detail":"ENOSPC.txt: \\"..\\" is refused"}\n',
    );
    assert.strictEqual(refused?._tag, "WorkerFailed");
  });
});

describe("runtime/worker/WorkerRunner", () => {
  it.effect("creates under the hardening baseline, mounting every volume NoCopy", () =>
    onEngine(
      Effect.gen(function* () {
        const runner = yield* WorkerRunner.WorkerRunner;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* runner.create(request({ kind: "hand-over", user: undefined }));
        const [created] = yield* control.created;
        const resolved = created?.resolved;
        // Every capability dropped first, on a read-only root, NoCopy volumes: @alloco/runtime/engine/Hardening.test.ts.
        assert.deepStrictEqual(resolved?.capabilities, ["CHOWN", "DAC_READ_SEARCH"]);
        assert.strictEqual(resolved?.network.mode, "none");
        assert.strictEqual(resolved?.restart, "never");
        assert.deepStrictEqual(resolved?.mounts, [
          { kind: "volume", source: "alloco.test.vol", target: "/v", readOnly: false },
        ]);
        assert.deepStrictEqual(resolved?.user, { uid: 0, gid: 0 });
        assert.strictEqual(created?.resolved.labels[Label.kind], "helper");
      }),
    ),
  );

  it.effect("runs a worker to a clean exit, harvests its output and removes it", () =>
    onEngine(
      Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        const seen: Array<string> = [];
        const runner = yield* WorkerRunner.WorkerRunner;
        const ready = yield* Deferred.make<ContainerId>();
        const fiber = yield* Effect.forkChild(
          runner.run(request(), {
            onCreated: () => Effect.sync(() => seen.push("created")),
            onStarted: (id) =>
              Effect.andThen(
                Effect.sync(() => seen.push("started")),
                Deferred.succeed(ready, id),
              ),
            onExited: (result) => Effect.sync(() => seen.push(`exited ${result.exitCode}`)),
          }),
        );
        const containerId = yield* Deferred.await(ready);
        yield* control.appendLogs(containerId, [log("seeded 3 files\n")]);
        yield* control.exit(containerId, { exitCode: 0 });
        const result = yield* Fiber.join(fiber);
        assert.deepStrictEqual(result, { containerId, exitCode: 0, logs: "seeded 3 files\n" });
        assert.deepStrictEqual(seen, ["created", "started", "exited 0"]);
        yield* expect(liveContainers, []);
      }),
    ),
  );

  it.effect("fails a non-zero exit with its logs, and a full volume as a disk cap", () =>
    onEngine(
      Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        const failing = yield* started(request());
        yield* control.appendLogs(failing.containerId, [log("sh: bad substitution\n")]);
        yield* control.exit(failing.containerId, { exitCode: 2 });
        const failed = yield* Fiber.join(failing.fiber).pipe(Effect.flip);
        assert.strictEqual(failed._tag, "WorkerFailed");
        assert.strictEqual(
          failed._tag === "WorkerFailed" ? failed.logs : "",
          "sh: bad substitution\n",
        );

        const filling = yield* started(request({ stepIdx: 3 }));
        yield* control.appendLogs(filling.containerId, [log("cp: No space left on device\n")]);
        yield* control.exit(filling.containerId, { exitCode: 1 });
        const full = yield* Fiber.join(filling.fiber).pipe(Effect.flip);
        assert.strictEqual(full._tag, "WorkerDiskCapReached");
        yield* expect(liveContainers, []);
      }),
    ),
  );

  it.effect("keeps only the tail of long output without splitting UTF-8 code points", () =>
    onEngine(
      Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        const runner = yield* WorkerRunner.WorkerRunner;
        const containerId = yield* runner.create(request());
        yield* control.appendLogs(containerId, [log("0123456789"), log("abcdef")]);
        const harvested = yield* runner.harvest(containerId, 8);
        assert.strictEqual(harvested.logs, "89abcdef");

        const multi = yield* runner.create(request({ stepIdx: 4 }));
        const euros = Str.repeat(30_000)("€");
        yield* control.appendLogs(multi, [log(euros)]);
        const utf8 = yield* runner.harvest(multi);
        assert.isFalse(Str.includes("\uFFFD")(utf8.logs));
        assert.isAtMost(Buffer.byteLength(utf8.logs, "utf8"), 64 * 1024);
        assert.isAbove(utf8.logs.length, 21_000);
      }),
    ),
  );

  it.effect("masks secrets before it cuts the tail, so the cut leaves no piece of one", () =>
    onEngine(
      Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        const runner = yield* WorkerRunner.WorkerRunner;
        const containerId = yield* runner.create(
          request({ alsoSecret: [Redacted.make("TOPSECRETVALUE")] }),
        );
        const secret = "TOPSECRETVALUE";
        // The 64 KiB cut falls 4 characters into the secret, and a chunk boundary 7 into it.
        const after = "y".repeat(64 * 1024 - secret.length + 4);
        yield* control.appendLogs(containerId, [
          log(`start ${secret.slice(0, 7)}`),
          log(`${secret.slice(7)}${after}`),
        ]);
        const harvested = yield* runner.harvest(containerId);
        for (const piece of ["TOP", "SECRET", "VALUE", "LUE"]) {
          assert.notInclude(harvested.logs, piece);
        }
        assert.isTrue(harvested.logs.endsWith(after));
      }),
    ),
  );

  it.effect("enforces the deadline even while onStarted is blocked in backoff", () =>
    onEngine(
      Effect.gen(function* () {
        const runner = yield* WorkerRunner.WorkerRunner;
        const entered = yield* Deferred.make<ContainerId>();
        const release = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          runner.run(request({ deadlineMs: 1_000 }), {
            onStarted: (id) =>
              Effect.andThen(Deferred.succeed(entered, id), Deferred.await(release)),
          }),
        );
        const containerId = yield* Deferred.await(entered);
        yield* expect(runner.inspectPhase(containerId), "running");
        yield* TestClock.adjust("1 second");
        yield* expect(runner.inspectPhase(containerId), "exited");
        yield* Deferred.succeed(release, undefined);
        const timedOut = yield* Fiber.join(fiber).pipe(Effect.flip);
        assert.strictEqual(timedOut._tag, "WorkerTimedOut");
        yield* expect(liveContainers, []);

        // A worker that already exited cleanly before its deadline succeeds even if onStarted unblocks late.
        const control = yield* FakeEngine.FakeEngineControl;
        const enteredDone = yield* Deferred.make<ContainerId>();
        const releaseDone = yield* Deferred.make<void>();
        const cleanFiber = yield* Effect.forkChild(
          runner.run(request({ stepIdx: 5, deadlineMs: 1_000 }), {
            onStarted: (id) =>
              Effect.andThen(Deferred.succeed(enteredDone, id), Deferred.await(releaseDone)),
          }),
        );
        const cleanId = yield* Deferred.await(enteredDone);
        yield* control.appendLogs(cleanId, [log("finished early\n")]);
        yield* control.exit(cleanId, { exitCode: 0 });
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.succeed(releaseDone, undefined);
        const cleanResult = yield* Fiber.join(cleanFiber);
        assert.deepStrictEqual(cleanResult, {
          containerId: cleanId,
          exitCode: 0,
          logs: "finished early\n",
        });
        yield* expect(liveContainers, []);
      }),
    ),
  );

  it.effect(
    "records timeout before removing the container and resumes timed_out deterministically",
    () =>
      onEngine(
        Effect.gen(function* () {
          const control = yield* FakeEngine.FakeEngineControl;
          const runner = yield* WorkerRunner.WorkerRunner;
          const ready = yield* Deferred.make<ContainerId>();
          const seenEvents: Array<string> = [];
          let recordedTimeout: WorkerRunner.WorkerTimeoutRecord | undefined;
          const fiber = yield* Effect.forkChild(
            runner.run(request({ deadlineMs: 2_000 }), {
              onStarted: (id) => Deferred.succeed(ready, id),
              onTimedOut: Effect.fn("onTimedOut")(function* (timeout) {
                recordedTimeout = timeout;
                const live = yield* liveContainers;
                seenEvents.push(live.length === 1 ? "present-before-remove" : "already-gone");
              }),
            }),
          );
          const containerId = yield* Deferred.await(ready);
          yield* control.appendLogs(containerId, [log("hung on mirror\n")]);
          yield* TestClock.adjust("2 seconds");
          const first = yield* Fiber.join(fiber).pipe(Effect.flip);
          assert.strictEqual(first._tag, "WorkerTimedOut");
          assert.deepStrictEqual(seenEvents, ["present-before-remove"]);
          assert.isDefined(recordedTimeout);
          yield* expect(liveContainers, []);

          if (recordedTimeout === undefined) return;
          const resumed = yield* Effect.flip(
            runner.resume(request({ deadlineMs: 2_000 }), {
              phase: "timed_out",
              ...recordedTimeout,
            }),
          );
          assert.strictEqual(resumed._tag, "WorkerTimedOut");
          if (resumed._tag === "WorkerTimedOut") {
            assert.strictEqual(resumed.logs, "hung on mirror\n");
            assert.strictEqual(resumed.deadlineAt, 2_000);
          }
        }),
      ),
  );

  it.effect("stops, kills, harvests and removes a worker past its absolute deadline", () =>
    onEngine(
      Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        const { fiber, containerId } = yield* started(request({ kind: "file-helper" }));
        yield* control.appendLogs(containerId, [log("still copying\n")]);
        yield* TestClock.adjust("599 seconds");
        assert.isUndefined(fiber.pollUnsafe());
        yield* TestClock.adjust("1 second");
        const timedOut = yield* Fiber.join(fiber).pipe(Effect.flip);
        assert.strictEqual(timedOut._tag, "WorkerTimedOut");
        if (timedOut._tag === "WorkerTimedOut") {
          assert.strictEqual(timedOut.deadlineAt, 600_000);
          assert.strictEqual(timedOut.durationMs, 600_000);
          assert.strictEqual(timedOut.logs, "still copying\n");
        }
        const calls = yield* control.calls;
        const tail = Arr.drop(calls, calls.indexOf("wait container") + 1);
        assert.deepStrictEqual(tail, [
          "stop container",
          "inspect container",
          "inspect container",
          "inspect container",
          "logs",
          "remove container",
        ]);
        yield* expect(liveContainers, []);
      }),
    ),
  );

  it.effect("leaves a worker that will not die running, lent, and never recorded as done", () =>
    Effect.gen(function* () {
      // Stop and kill are sent and answered, yet the process lives on (say, stuck in the kernel).
      let killed = false;
      const stubborn = WorkerRunner.layer.pipe(
        Layer.provideMerge(
          Layer.effect(
            Engine,
            Effect.map(Engine, (engine) =>
              Engine.of({
                ...engine,
                stopContainer: () => Effect.void,
                killContainer: () =>
                  Effect.sync(() => {
                    killed = true;
                  }),
                waitContainer: (id) =>
                  killed ? Effect.succeed({ exitCode: 137 }) : engine.waitContainer(id),
              }),
            ),
          ),
        ),
        Layer.provideMerge(FakeEngine.layer({ installation: "inst1" })),
      );
      const context = yield* Layer.build(stubborn);
      yield* Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(WORKER);
        yield* engineVolume;
        const runner = yield* WorkerRunner.WorkerRunner;
        const ready = yield* Deferred.make<ContainerId>();
        const timedOut: Array<string> = [];
        const fiber = yield* Effect.forkChild(
          runner.run(request({ kind: "file-helper" }), {
            onStarted: (id) => Deferred.succeed(ready, id),
            onTimedOut: (record) => Effect.sync(() => timedOut.push(record.containerId)),
          }),
        );
        const containerId = yield* Deferred.await(ready);
        yield* TestClock.adjust("600 seconds");
        const failure = yield* Fiber.join(fiber).pipe(Effect.flip);
        assert.include(failure, { _tag: "WorkerUnstoppable", containerId });
        assert.deepStrictEqual(timedOut, [], "nothing it was lent is handed back");
        yield* expect(
          Effect.map(
            liveContainers,
            Arr.map((container) => container.id),
          ),
          [containerId],
        );
      }).pipe(Effect.provideContext(context));
    }),
  );

  it.effect("finds a step's worker by its labels and resumes it on the recorded deadline", () =>
    onEngine(
      Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        const runner = yield* WorkerRunner.WorkerRunner;
        const containerId = yield* runner.create(request());
        yield* runner.start(containerId);
        yield* expect(runner.findContainer(OPERATION, 2), Option.some(containerId));
        yield* expect(runner.findContainer(OPERATION, 3), Option.none());
        // A server's image may carry any label: only a worker's kind is believed.
        const engine = yield* Engine;
        yield* engine.createContainer({
          name: "alloco.test.claims-step-3",
          kind: "server",
          image: request().image,
          user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
          capAdd: [],
          resources: { cpuMillis: 500, memoryBytes: 256 * 1024 * 1024, pidsLimit: 64 },
          network: { mode: "none" },
          labels: Specs.stepLabels(OPERATION, 3),
        });
        yield* expect(runner.findContainer(OPERATION, 3), Option.none());
        yield* expect(runner.inspectPhase(containerId), "running");

        const fiber = yield* Effect.forkChild(
          runner.resume(request(), { phase: "started", containerId, deadlineAt: 60_000 }),
        );
        yield* TestClock.adjust("30 seconds");
        yield* control.exit(containerId, { exitCode: 0 });
        yield* expect(
          Effect.map(Fiber.join(fiber), (result) => result.exitCode),
          0,
        );

        const gone = yield* Effect.flip(
          runner.resume(request(), { phase: "started", containerId, deadlineAt: 60_000 }),
        );
        assert.strictEqual(gone._tag, "WorkerVanished");
      }),
    ),
  );

  it.effect("resumes only the recorded worker, removing one on its labels under another id", () =>
    onEngine(
      Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        const runner = yield* WorkerRunner.WorkerRunner;
        const engine = yield* Engine;
        const containerId = yield* runner.create(request());
        yield* runner.start(containerId);
        const stray = yield* engine.createContainer({
          ...specOf(request()),
          mounts: yield* workerMounts(engine, request()),
          name: "alloco.inst1.stray",
        });
        yield* runner.start(stray);
        const found = yield* runner.findContainers(OPERATION, 2);
        assert.sameMembers([...found], [containerId, stray]);

        const fiber = yield* Effect.forkChild(
          runner.resume(request(), { phase: "started", containerId, deadlineAt: 60_000 }),
        );
        yield* TestClock.adjust("1 second");
        yield* expect(runner.findContainers(OPERATION, 2), [containerId]);
        yield* control.exit(containerId, { exitCode: 0 });
        yield* expect(
          Effect.map(Fiber.join(fiber), (result) => result.containerId),
          containerId,
        );
        yield* expect(liveContainers, []);
      }),
    ),
  );

  it.effect(
    "maps a container that is gone to WorkerVanished without swallowing other failures",
    () =>
      Effect.gen(function* () {
        let logsFailure: EngineConflict | EngineError | EngineNotFound | undefined = undefined;
        let startFailure: EngineConflict | EngineNotFound | undefined = undefined;
        let removeFailure: EngineConflict | EngineNotFound | undefined = undefined;
        const decorated = WorkerRunner.layer.pipe(
          Layer.provideMerge(
            Layer.effect(
              Engine,
              Effect.map(Engine, (engine) =>
                Engine.of({
                  ...engine,
                  logs: (id, options) =>
                    logsFailure === undefined ? engine.logs(id, options) : Stream.fail(logsFailure),
                  startContainer: (id) =>
                    startFailure === undefined
                      ? engine.startContainer(id)
                      : Effect.fail(startFailure),
                  removeContainer: (id, options) =>
                    removeFailure === undefined
                      ? engine.removeContainer(id, options)
                      : Effect.fail(removeFailure),
                }),
              ),
            ),
          ),
          Layer.provideMerge(FakeEngine.layer({ installation: "inst1" })),
        );
        const context = yield* Layer.build(decorated);
        yield* Effect.gen(function* () {
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.addImage(WORKER);
          yield* engineVolume;
          yield* engineVolume;
          const runner = yield* WorkerRunner.WorkerRunner;
          const containerId = yield* runner.create(request());

          logsFailure = EngineNotFound.make({
            operation: "logs",
            kind: "container",
            id: containerId,
          });
          const vanishedOnLogs = yield* Effect.flip(runner.harvest(containerId));
          assert.include(vanishedOnLogs, { _tag: "WorkerVanished", containerId });

          logsFailure = EngineConflict.make({
            operation: "logs",
            detail: "configured logging driver does not support reading",
          });
          const driverConflict = yield* Effect.flip(runner.harvest(containerId));
          assert.strictEqual(driverConflict._tag, "EngineConflict");

          logsFailure = EngineError.make({
            operation: "logs",
            status: 500,
            detail: "daemon crashed",
          });
          const daemonError = yield* Effect.flip(runner.harvest(containerId));
          assert.strictEqual(daemonError._tag, "EngineError");
          logsFailure = undefined;

          startFailure = EngineNotFound.make({
            operation: "start container",
            kind: "container",
            id: containerId,
          });
          const vanishedOnStart = yield* Effect.flip(runner.start(containerId));
          assert.include(vanishedOnStart, { _tag: "WorkerVanished", containerId });

          startFailure = EngineConflict.make({
            operation: "start container",
            detail: "container is paused",
          });
          const pausedStart = yield* Effect.flip(runner.start(containerId));
          assert.strictEqual(pausedStart._tag, "EngineConflict");
          startFailure = undefined;

          removeFailure = EngineNotFound.make({
            operation: "remove container",
            kind: "container",
            id: containerId,
          });
          yield* runner.remove(containerId);

          removeFailure = EngineConflict.make({
            operation: "remove container",
            detail: "container is in use",
          });
          const busyRemove = yield* Effect.flip(runner.remove(containerId));
          assert.strictEqual(busyRemove._tag, "EngineConflict");
        }).pipe(Effect.provideContext(context));
      }),
  );

  it.effect("gives up on a kill that does not take: the worker is reported unstoppable", () =>
    Effect.gen(function* () {
      const killSent = yield* Deferred.make<void>();
      const stubborn = WorkerRunner.layer.pipe(
        Layer.provideMerge(
          Layer.effect(
            Engine,
            Effect.map(Engine, (engine) =>
              Engine.of({
                ...engine,
                stopContainer: () => Effect.void,
                killContainer: () => Deferred.succeed(killSent, undefined),
              }),
            ),
          ),
        ),
        Layer.provideMerge(FakeEngine.layer({ installation: "inst1" })),
      );
      const context = yield* Layer.build(stubborn);
      yield* Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(WORKER);
        yield* engineVolume;
        const { fiber, containerId } = yield* started(request({ deadlineMs: 2_000 }));
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.await(killSent);
        yield* TestClock.adjust("10 minutes");
        const failure = yield* Fiber.join(fiber).pipe(Effect.flip);
        assert.include(failure, { _tag: "WorkerUnstoppable", containerId });
      }).pipe(Effect.provideContext(context));
    }),
  );

  it.effect("harvests an exited worker without waiting on it, and never past a hung log", () =>
    Effect.gen(function* () {
      let hang = false;
      let waits = 0;
      const hung = WorkerRunner.layer.pipe(
        Layer.provideMerge(
          Layer.effect(
            Engine,
            Effect.map(Engine, (engine) =>
              Engine.of({
                ...engine,
                waitContainer: (id) =>
                  Effect.suspend(() => {
                    waits += 1;
                    return hang ? Effect.never : engine.waitContainer(id);
                  }),
                logs: (id, options) => (hang ? Stream.never : engine.logs(id, options)),
              }),
            ),
          ),
        ),
        Layer.provideMerge(FakeEngine.layer({ installation: "inst1" })),
      );
      const context = yield* Layer.build(hung);
      yield* Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(WORKER);
        yield* engineVolume;
        const runner = yield* WorkerRunner.WorkerRunner;
        const containerId = yield* runner.create(request());
        yield* runner.start(containerId);
        yield* control.exit(containerId, { exitCode: 0 });
        hang = true;
        const before = waits;
        const fiber = yield* Effect.forkChild(
          runner.resume(request(), { phase: "started", containerId, deadlineAt: 10_000_000 }),
        );
        yield* TestClock.adjust("2 minutes");
        const failure = yield* Fiber.join(fiber).pipe(Effect.flip);
        assert.include(failure, { _tag: "EngineOffline", operation: "worker logs" });
        assert.strictEqual(waits, before, "an exited worker is not waited on");
      }).pipe(Effect.provideContext(context));
    }),
  );

  it.effect("checks for lost volumes on create and preserves an exited worker's checkpoint", () =>
    onEngine(
      Effect.gen(function* () {
        const engine = yield* Engine;
        const runner = yield* WorkerRunner.WorkerRunner;
        const lost = request({
          mounts: [{ type: "volume", name: "alloco.test.gone", target: "/v" }],
        });
        const containerId = yield* runner.create(request());
        yield* runner.remove(containerId);
        const saved = yield* runner.resume(lost, {
          phase: "exited",
          containerId,
          exitCode: 0,
          logs: Masking.ownText("finished"),
        });
        assert.strictEqual(saved.logs, "finished");
        const failure = yield* Effect.flip(runner.run(lost));
        assert.include(failure, { _tag: "WorkerInvalidSpec" });
        assert.include(failure.message, "alloco.test.gone is lost; it is never recreated empty");
        yield* expect(liveContainers, []);
        const made = yield* engine.inspectVolume("alloco.test.gone").pipe(Effect.flip);
        assert.strictEqual(made._tag, "EngineNotFound");
      }),
    ),
  );
});
