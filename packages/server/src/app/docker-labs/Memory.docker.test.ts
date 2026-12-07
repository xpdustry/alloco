/**
 * A server's memory limit against the live kernel: a server allocating past it is OOM-killed by
 * the kernel, alloco records each run as out of memory (not a plain crash), restarts it on its
 * backoff until the third such run in ten minutes halts it, and a neighbour on the same bridge
 * keeps its one run throughout.
 */
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { HALTED_CAUSE } from "#lifecycle/reconciler/Causes.ts";
import * as TestStore from "#store/TestStore.ts";

import * as Lab from "./Lab.ts";

const MiB = 1024 * 1024;
const LIMITS = { cpuMillis: 1000, memoryMiB: 64, pidsLimit: 64 };

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

/** What `docker inspect` says of a container's memory: its limits, and how its last run ended. */
const MemoryInspect = Schema.Struct({
  State: Schema.Struct({
    Running: Schema.Boolean,
    OOMKilled: Schema.Boolean,
    ExitCode: Schema.Int,
    StartedAt: Schema.String,
  }),
  HostConfig: Schema.Struct({ Memory: Schema.Int, MemorySwap: Schema.Int }),
});
const decodeInspect = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(MemoryInspect)),
);
const inspectMemory = Effect.fn("inspectMemory")(function* (container: string) {
  const [found] = yield* Effect.flatMap(Lab.docker(["inspect", container]), decodeInspect);
  if (found === undefined) return yield* Effect.die(`docker inspect ${container} said nothing`);
  return found;
});

const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);

layer(TestStore.platform, { excludeTestServices: true })("Lab: memory limit and OOM", (it) => {
  it.effect(
    "records each kernel OOM kill as out of memory, backs off, halts, spares the neighbour",
    () =>
      Lab.live(() =>
        Effect.gen(function* () {
          const scene = yield* Lab.setUp("/etc/eula.txt");
          const neighbour = yield* Lab.probeServer(scene, { name: "steady", limits: LIMITS });
          yield* Lab.ask(neighbour.unitId, "ping", "pong steady");
          const neighbourBefore = yield* inspectMemory(neighbour.container);
          const [neighbourRun] = yield* Lab.runsOf(scene, neighbour.unitId);
          assert.isDefined(neighbourRun);

          const hog = yield* Lab.probeServer(scene, { name: "hog", mode: "hog", limits: LIMITS });
          const limits = yield* inspectMemory(hog.container);
          assert.strictEqual(limits.HostConfig.Memory, LIMITS.memoryMiB * MiB);
          assert.strictEqual(
            limits.HostConfig.MemorySwap,
            LIMITS.memoryMiB * MiB,
            "no swap on top",
          );

          const halted = yield* Lab.eventually(
            Effect.gen(function* () {
              const unit = yield* Lab.unitNow(scene, hog.unitId);
              if (unit.observedState !== "halted") {
                return yield* NotYet.make({
                  detail: `${unit.observedState} (${unit.runtime.cause})`,
                });
              }
              return unit;
            }),
            { within: "120 seconds", every: "500 millis" },
          );
          assert.strictEqual(halted.runtime.cause, HALTED_CAUSE);
          assert.strictEqual(halted.wantedState, "running", "the person's wish is kept");

          const runs = yield* Lab.runsOf(scene, hog.unitId);
          assert.deepStrictEqual(
            Arr.map(runs, (run) => [run.cause, run.exitCode]),
            [
              ["oom", 137],
              ["oom", 137],
              ["oom", 137],
            ],
            "three kernel OOM kills, none taken for a plain crash",
          );
          // The crash backoff: 1 s after the first, 2 s after the second, from each exit to the
          // next start (Docker's own clock on both sides).
          const gaps = Arr.map(Arr.zip(runs, Arr.drop(runs, 1)), ([before, after]) =>
            before.exitedAt === null ? -1 : millis(after.startedAt) - millis(before.exitedAt),
          );
          yield* Effect.logInfo("hog restart gaps (ms)", gaps);
          assert.isAtLeast(gaps[0] ?? -1, 1000);
          assert.isAtLeast(gaps[1] ?? -1, 2000);
          const last = yield* inspectMemory(hog.container);
          assert.isFalse(last.State.Running);
          // Not `OOMKilled`: Docker misses about one kernel OOM kill in ten, which the runs above
          // must read as out of memory all the same.
          assert.strictEqual(last.State.ExitCode, 137);

          const neighbourAfter = yield* inspectMemory(neighbour.container);
          assert.isTrue(neighbourAfter.State.Running);
          assert.isFalse(neighbourAfter.State.OOMKilled);
          assert.strictEqual(neighbourAfter.State.StartedAt, neighbourBefore.State.StartedAt);
          const neighbourRuns = yield* Lab.runsOf(scene, neighbour.unitId);
          assert.deepStrictEqual(
            Arr.map(neighbourRuns, (run) => [run.id, run.exitedAt]),
            [[neighbourRun.id, null]],
            "the neighbour is still in its first run",
          );
          yield* Lab.ask(neighbour.unitId, "ping", "pong steady");
          yield* Lab.noLockOrderViolations;
        }),
      ),
  );
});
