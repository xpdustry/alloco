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
import * as TestClock from "effect/testing/TestClock";

import { Engine } from "#engine/Engine.ts";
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

/** Runs `test` on a fresh engine that has alloco's image, and that `wrap` may change. */
const onEngine = Effect.fn("onEngine")(function* <A, E>(
  test: Effect.Effect<A, E, WorkerRunner.WorkerRunner | Engine | FakeEngine.FakeEngineControl>,
  wrap: (engine: Engine["Service"]) => Partial<Engine["Service"]> = () => ({}),
) {
  const wrapped = Layer.effect(
    Engine,
    Effect.map(Engine, (engine) => Engine.of({ ...engine, ...wrap(engine) })),
  );
  const context = yield* WorkerRunner.layer.pipe(
    Layer.provideMerge(wrapped),
    Layer.provideMerge(FakeEngine.layer({ installation: "inst1" })),
    Layer.build,
  );
  return yield* Effect.gen(function* () {
    const control = yield* FakeEngine.FakeEngineControl;
    yield* control.addImage(WORKER);
    yield* engineVolume;
    return yield* test;
  }).pipe(Effect.provideContext(context));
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

const running = Effect.fnUntraced(function* (ready: Deferred.Deferred<ContainerId>) {
  const id = yield* Deferred.await(ready);
  const runner = yield* WorkerRunner.WorkerRunner;
  yield* runner.inspectPhase(id).pipe(Effect.repeat({ until: (phase) => phase === "running" }));
  return id;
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

  it("lets few kinds run as root, with a capability or online, and none with FOWNER", () => {
    const kinds = Object.entries(Specs.KIND_DEFAULTS);
    const having = (has: (defaults: (typeof Specs.KIND_DEFAULTS)["seed"]) => boolean) =>
      Arr.flatMap(kinds, ([kind, defaults]) => (has(defaults) ? [kind] : []));
    assert.deepStrictEqual(
      having(({ root }) => root),
      ["hand-over", "seed", "backup-copy", "backup-pack", "resolve-user", "restore-shared"],
    );
    assert.deepStrictEqual(
      Object.fromEntries(
        Arr.flatMap(kinds, ([kind, { capabilities }]) =>
          capabilities.length === 0 ? [] : [[kind, capabilities]],
        ),
      ),
      {
        "hand-over": ["CHOWN", "DAC_READ_SEARCH"],
        seed: ["CHOWN", "DAC_OVERRIDE"],
        "backup-copy": ["DAC_READ_SEARCH"],
        "restore-shared": ["CHOWN", "DAC_OVERRIDE"],
        buildkit: ["SETUID", "SETGID"],
      },
    );
    assert.deepStrictEqual(
      having(({ network }) => network !== "none"),
      ["install-step", "git-fetch", "buildkit"],
    );
  });

  it("gives every worker a read-only root filesystem and no more capabilities than its kind", () => {
    assert.deepInclude(specOf(request()), { readOnlyRootfs: true, capAdd: [] });
  });

  it("clamps a borrowing worker to the lender's limits, never above its own", () => {
    const lender = { cpuMillis: 250, memoryBytes: 128 * MiB, pidsLimit: 1024 };
    assert.deepStrictEqual(specOf(request({ lender })).resources, {
      cpuMillis: 250,
      memoryBytes: 128 * MiB,
      pidsLimit: 512,
    });
    const network = { mode: "bridge", network: "alloco.inst1.prj_1" } as const;
    const install = specOf(request({ kind: "install-step", lender, network }));
    assert.deepStrictEqual(install.resources, lender);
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
    const root = { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) };
    const bridge = { mode: "bridge", network: "alloco.inst1.builds" } as const;
    const reasons = Arr.map(
      [
        { user: root },
        { user: undefined },
        { kind: "hand-over" },
        { network: bridge },
        { kind: "install-step" },
        { kind: "git-fetch", network: bridge, user: root },
        { userNamespaces: true },
        { mounts: [] },
      ] satisfies ReadonlyArray<Partial<Specs.WorkerRequest>>,
      (overrides) => reasonOf(request(overrides)),
    );
    assert.deepStrictEqual(reasons, [
      "never runs as root",
      "needs the volume owner's uid",
      "runs only as root",
      "runs with network none, not bridge",
      "runs with network bridge, not none",
      "never runs as root",
      "nests no user namespaces",
      "mounts nothing to work on",
    ]);
  });

  const classify = (exitCode: number, logs: string) =>
    Specs.classifyFailure(exitCode, Masking.ownText(logs));

  it.each([
    [0, "No space left on device", undefined],
    [
      1,
      "copying\ncp: write error: No space left on device\n",
      "cp: write error: No space left on device",
    ],
    [1, "tar: ENOSPC", "tar: ENOSPC"],
    [1, "write: EDQUOT", "write: EDQUOT"],
    [1, "Disk quota exceeded", "Disk quota exceeded"],
    [2, "tar: ./a: Wrote only 3072 of 10240 bytes", "tar: ./a: Wrote only 3072 of 10240 bytes"],
    [2, "syntax error", "exit code 2"],
    // A contained worker's own word goes before its output.
    [3, 'alloco-result {"status":"disk_full","detail":"a/b: full"}\n', "a/b: full"],
    [2, 'alloco-result {"status":"refused","detail":"ENOSPC.txt is refused"}\n', "exit code 2"],
  ])("exit code %i with %j is a full disk or not", (exitCode, logs, expected) => {
    const failure = classify(exitCode, logs);
    const said = failure?.diskFull ?? failure?.message;
    assert.strictEqual(said, expected);
  });
});

describe("runtime/worker/WorkerRunner", () => {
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
            beforeStart: (id) =>
              Effect.andThen(
                Effect.sync(() => seen.push("started")),
                Deferred.succeed(ready, id),
              ),
            onExited: (result) => Effect.sync(() => seen.push(`exited ${result.exitCode}`)),
          }),
        );
        const containerId = yield* running(ready);
        yield* control.appendLogs(containerId, [log("seeded 3 files\n")]);
        yield* control.exit(containerId, { exitCode: 0 });
        const result = yield* Fiber.join(fiber);
        assert.deepStrictEqual(result, { containerId, exitCode: 0, logs: "seeded 3 files\n" });
        assert.deepStrictEqual(seen, ["created", "started", "exited 0"]);
        yield* expect(liveContainers, []);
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
        yield* control.exit(containerId, { exitCode: 0 });
        const harvested = yield* runner.harvest(containerId);
        for (const piece of ["TOP", "SECRET", "VALUE", "LUE"]) {
          assert.notInclude(harvested.logs, piece);
        }
        assert.isTrue(harvested.logs.endsWith(after));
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
              beforeStart: (id) => Deferred.succeed(ready, id),
              onTimedOut: Effect.fn("onTimedOut")(function* (timeout) {
                recordedTimeout = timeout;
                const live = yield* liveContainers;
                seenEvents.push(live.length === 1 ? "present-before-remove" : "already-gone");
              }),
            }),
          );
          const containerId = yield* running(ready);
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

  it.effect("leaves a worker that will not die running, lent, and never recorded as done", () => {
    // Stop and kill are answered, yet the process lives on (say, stuck in the kernel).
    const stubborn = { stopContainer: () => Effect.void, killContainer: () => Effect.void };
    return onEngine(
      Effect.gen(function* () {
        const runner = yield* WorkerRunner.WorkerRunner;
        const ready = yield* Deferred.make<ContainerId>();
        const recorded: Array<string> = [];
        const fiber = yield* Effect.forkChild(
          runner.run(request({ kind: "file-helper" }), {
            beforeStart: (id) => Deferred.succeed(ready, id),
            onTimedOut: (record) => Effect.sync(() => recorded.push(record.containerId)),
          }),
        );
        const containerId = yield* running(ready);
        yield* TestClock.adjust("20 minutes");
        const failure = yield* Fiber.join(fiber).pipe(Effect.flip);
        assert.include(failure, { _tag: "WorkerUnstoppable", containerId });
        assert.deepStrictEqual(recorded, [], "nothing it was lent is handed back");
        const live = yield* liveContainers;
        assert.strictEqual(live.length, 1);
      }),
      () => stubborn,
    );
  });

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

        const hung = yield* runner.create(request());
        yield* runner.start(hung);
        const late = yield* Effect.forkChild(
          Effect.flip(
            runner.resume(request(), { phase: "started", containerId: hung, deadlineAt: 60_000 }),
          ),
        );
        yield* TestClock.adjust("29 seconds");
        assert.isUndefined(late.pollUnsafe());
        yield* TestClock.adjust("1 minute");
        assert.isDefined(late.pollUnsafe(), "a restart gives it no fresh deadline");
        yield* expect(
          Effect.map(Fiber.join(late), (failure) => [
            failure._tag,
            "deadlineAt" in failure ? failure.deadlineAt : undefined,
          ]),
          ["WorkerTimedOut", 60_000],
        );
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

  it.effect("harvests an exited worker without waiting on it, and never past a hung log", () =>
    onEngine(
      Effect.gen(function* () {
        const control = yield* FakeEngine.FakeEngineControl;
        const runner = yield* WorkerRunner.WorkerRunner;
        const containerId = yield* runner.create(request());
        yield* runner.start(containerId);
        yield* control.exit(containerId, { exitCode: 0 });
        const fiber = yield* Effect.forkChild(
          runner.resume(request(), { phase: "started", containerId, deadlineAt: 10_000_000 }),
        );
        yield* TestClock.adjust("2 minutes");
        const failure = yield* Fiber.join(fiber).pipe(Effect.flip);
        assert.include(failure, { _tag: "EngineOffline", operation: "worker logs" });
      }),
      () => ({
        logs: () => Stream.never,
        waitContainer: () => Effect.die("an exited worker is not waited on"),
      }),
    ),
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
