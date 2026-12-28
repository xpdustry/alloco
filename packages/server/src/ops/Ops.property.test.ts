/**
 * Seeded property sweep over the operation runner: random step outcomes, destructive flags,
 * cleanup failures, commit-boundary crashes, retries, abandons and reboots, asserting that
 * locks are never stranded, `done` always matches world state, and every operation reaches an end.
 */
import type { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";

import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import type { CommitCoordinator } from "#store/Commit.ts";
import type { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import type * as Journal from "./Journal.ts";
import { StepFailed, StepRefused } from "./OperationErrors.ts";
import type * as StepDefinitions from "./StepDefinitions.ts";
import * as TestCrash from "./TestCrash.ts";
import { TestOperationRunner as OperationRunner } from "./TestOperationRunner.ts";
import {
  held,
  type Node,
  onNode,
  operation,
  registry,
  scene,
  stepStates,
  submit,
} from "./TestOps.ts";

/** mulberry32: a seeded generator, so a counterexample replays from its seed alone. */
const generator = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * How one attempt at a step ends: `undone` ran, but what it did was undone before the runner
 * looked, as a server that crashed right after its start.
 */
const OUTCOMES = ["ok", "ok", "ok", "fail", "refuse", "die", "undone"] as const;
type Outcome = (typeof OUTCOMES)[number];

/** What one seed does: its step outcomes, cleanups and crashes all drawn from it, in order. */
interface Run {
  readonly seed: number;
  readonly pick: <A>(choices: ReadonlyArray<A>) => A;
  readonly chance: (p: number) => boolean;
  /** Each step's effect on the world, present while it holds: a server it started. */
  readonly world: Set<number>;
  /** The steps that change data in place: once one started, a failure waits on a person. */
  readonly destructive: Set<number>;
  /** Which of the two ways a failure goes this seed reached, so the seeds together cover both. */
  readonly reached: Set<"waited" | "failed by itself">;
  /** Off for the final drive to an end: every cleanup then succeeds. */
  calm: boolean;
  readonly trace: Array<string>;
}

const runOf = (seed: number): Run => {
  const next = generator(seed);
  return {
    seed,
    pick: (choices) => Option.getOrThrow(Arr.get(choices, Math.floor(next() * choices.length))),
    chance: (p) => next() < p,
    world: new Set(),
    destructive: new Set(),
    reached: new Set(),
    calm: false,
    trace: [],
  };
};

/** A step that changes the world, declares it, and ends as the seed says. */
const scriptedStep = (run: Run, idx: number): StepDefinitions.StepHandler => ({
  destructive: run.destructive.has(idx),
  run: Effect.fn("scripted")(function* () {
    const outcome: Outcome = run.calm ? "ok" : run.pick(OUTCOMES);
    run.trace.push(`step ${idx}: ${outcome}`);
    if (outcome === "refuse") return yield* StepRefused.make({ reason: `step ${idx} refuses` });
    run.world.add(idx);
    if (outcome === "fail") return yield* StepFailed.make({ reason: `step ${idx} fails` });
    if (outcome === "die") return yield* Effect.die(`step ${idx} dies`);
    if (outcome === "undone") run.world.delete(idx);
  }),
  cleanup: () => {
    const fails = !run.calm && run.chance(0.25);
    run.trace.push(`cleanup: ${fails ? "fails" : "ok"}`);
    return fails ? StepFailed.make({ reason: "cleanup fails" }) : Effect.void;
  },
  postcondition: () =>
    run.world.has(idx) ? Effect.void : StepFailed.make({ reason: `step ${idx}'s effect is gone` }),
});

/** Every lock belongs to an operation that has not ended. */
const strandedHolds = TestAccess.select`
  SELECT 'lock ' || l.resource_key FROM operation_lock l
    JOIN operation o ON o.id = l.operation_id WHERE o.finished_at IS NOT NULL
`;

const checkInvariants = Effect.fn("checkInvariants")(function* (
  run: Run,
  node0: Node,
  id: Ids.OperationId,
) {
  const where = () => `seed ${run.seed}: ${Arr.join(run.trace, " → ")}`;
  const record = yield* operation(id);
  const stranded = yield* strandedHolds;
  assert.deepStrictEqual(stranded, [], where());
  // Only a destructive step started, or an ending a failed cleanup stopped short, waits on a person.
  const destructiveStarted = record.steps.some(
    (step) => step.attempts > 0 && run.destructive.has(step.idx),
  );
  if (record.state === "failed" && !destructiveStarted) run.reached.add("failed by itself");
  if (record.state === "needs_attention") {
    if (destructiveStarted) run.reached.add("waited");
    assert.isTrue(
      destructiveStarted || (record.error ?? "").includes("cleanup failed"),
      `in attention with nothing destructive started (${record.error}): ${where()}`,
    );
  }
  if (record.finishedAt !== null) {
    const left = yield* held;
    assert.deepStrictEqual(left, [], where());
  }
  // What the panel last heard is what the journal says.
  const changes = yield* node0.changes;
  const announced = Arr.last(changes);
  assert.deepStrictEqual(
    announced,
    Option.some(`${record.state}:${Arr.join(stepStates(record), ",")}`),
    where(),
  );
  return record;
});

/** What a person does next, or a restart; each may die at one of the commits it makes. */
const ACTIONS = ["retry", "retry", "abandon", "reboot", "undo-then-retry"] as const;

/** One seed's node: its scripted steps, and boots that may die at a commit. */
const roundOf = (node0: Node, seed: number) => {
  const run = runOf(seed);
  for (const idx of [0, 1, 2]) if (run.chance(0.4)) run.destructive.add(idx);
  run.trace.push(`destructive: ${Arr.join(Arr.map([...run.destructive], String), ",")}`);
  const steps = registry({
    first: scriptedStep(run, 0),
    second: scriptedStep(run, 1),
    third: scriptedStep(run, 2),
  });
  /** One boot: it runs `body` and then whatever it resumed, unless it dies at a commit first. */
  const boot = Effect.fn("propertyRound.boot")(function* <A, E>(
    crashAt: number | undefined,
    body: Effect.Effect<A, E, OperationRunner | ReadDb | CommitCoordinator>,
  ) {
    const crash = TestCrash.make();
    const out = yield* Ref.make(Option.none<A>());
    yield* node0.boot(
      steps,
      crash,
    )(
      Effect.gen(function* () {
        crash.arm(crashAt);
        yield* crash.attempt(
          Effect.flatMap(Effect.orDie(body), (value) => Ref.set(out, Option.some(value))),
        );
      }),
    );
    if (crash.crashed()) run.trace.push(`crash at commit ${crashAt}`);
    return yield* Ref.get(out);
  });
  return {
    node0,
    run,
    steps,
    boot,
    crashPoint: () => (run.chance(0.3) ? run.pick([1, 2, 3, 4, 5]) : undefined),
    where: () => `seed ${seed}: ${Arr.join(run.trace, " → ")}`,
  };
};

type Round = ReturnType<typeof roundOf>;

const resumedAll = Effect.fn("propertyRound.resumedAll")(function* (id: Ids.OperationId) {
  const operationRunner = yield* OperationRunner;
  yield* operationRunner.resumeAll;
  return yield* operationRunner.awaitOperation(id);
});

/** A person's answer: a retry is refused exactly when the end is decided, an abandon never here. */
const answer = Effect.fn("propertyRound.answer")(function* (
  round: Round,
  admin: Principal,
  id: Ids.OperationId,
  decision: "retry" | "abandon",
  decided: boolean,
) {
  const operationRunner = yield* OperationRunner;
  const answered = yield* Effect.result(operationRunner.recover(admin, id, decision));
  assert.strictEqual(Result.isFailure(answered), decision === "retry" && decided, round.where());
  return yield* operationRunner.awaitOperation(id);
});

/** One turn of random decisions and restarts; `true` once the operation ended. */
const randomTurn = Effect.fn("propertyRound.randomTurn")(function* (
  round: Round,
  admin: Principal,
  id: Ids.OperationId,
) {
  const { run, node0, steps } = round;
  const record = yield* node0.boot(steps)(checkInvariants(run, node0, id));
  if (record.state === "done") {
    for (const step of record.steps) assert.isTrue(run.world.has(step.idx), round.where());
  }
  if (record.finishedAt !== null) return true;
  const action = record.state === "running" ? "reboot" : run.pick(ACTIONS);
  run.trace.push(action);
  const effects = Arr.fromIterable(run.world);
  // Something else undid what done steps had done: one of them, or sometimes all of them at once.
  if (action === "undo-then-retry" && effects.length > 0) {
    if (run.chance(0.5)) run.world.clear();
    else run.world.delete(run.pick(effects));
  }
  const decision = action === "abandon" ? "abandon" : "retry";
  yield* round.boot(
    round.crashPoint(),
    action === "reboot" ? resumedAll(id) : answer(round, admin, id, decision, endDecided(record)),
  );
  return false;
});

/** Restarts, and a person's abandon alone, end every operation still open. */
const calmTurn = Effect.fn("propertyRound.calmTurn")(function* (
  round: Round,
  admin: Principal,
  id: Ids.OperationId,
) {
  const { run, node0, steps } = round;
  const record = yield* node0.boot(steps)(
    Effect.andThen(resumedAll(id), checkInvariants(run, node0, id)),
  );
  if (record.finishedAt !== null) return true;
  // A decided end needs no second decision: a restart finishes it alone.
  assert.isFalse(endDecided(record), round.where());
  if (record.state === "needs_attention") {
    yield* node0.boot(steps)(
      Effect.flatMap(OperationRunner, (operationRunner) =>
        operationRunner.recover(admin, id, "abandon"),
      ),
    );
  }
  return false;
});

const propertyRound = Effect.fn("propertyRound")(function* (node0: Node, seed: number) {
  const round = roundOf(node0, seed);
  const { run, steps } = round;
  const tags = Arr.take(["first", "second", "third"], 1 + run.pick([0, 1, 2]));
  const { admin, paper } = yield* node0.boot(steps)(scene());
  const submitted = yield* round.boot(
    round.crashPoint(),
    Effect.gen(function* () {
      const id = yield* submit(admin, paper, tags);
      yield* (yield* OperationRunner).awaitOperation(id);
      return id;
    }),
  );
  // Died before the operation was durable, or as it was.
  if (Option.isNone(submitted)) return run.reached;
  const id = submitted.value;
  for (let turn = 0; turn < 6; turn += 1) {
    if (yield* randomTurn(round, admin, id)) return run.reached;
  }
  run.calm = true;
  run.trace.push("calm");
  for (let turn = 0; turn < 3; turn += 1) {
    if (yield* calmTurn(round, admin, id)) return run.reached;
  }
  const last = yield* node0.boot(steps)(checkInvariants(run, node0, id));
  assert.isNotNull(last.finishedAt, `never ended: ${round.where()}`);
  return run.reached;
});

/** Whether the operation's end is already decided, as the runner reads it from the journal. */
const endDecided = (record: Journal.OperationRecord) =>
  (record.state === "running" || record.state === "needs_attention") &&
  (record.phase._tag === "abandoning" ||
    record.steps.some((step) => step.state === "cancelled" || step.state === "failed"));

const PROPERTY_SEEDS = 40;

layer(TestStore.platform, { buildPerTest: true })("ops runner properties", (it) => {
  it.effect(
    "never strands a hold, never claims done on what no longer holds, and always reaches an end",
    () =>
      Effect.gen(function* () {
        const reached = yield* Effect.forEach(
          Arr.range(1, PROPERTY_SEEDS),
          (seed) => onNode((node0) => propertyRound(node0, seed)),
          { concurrency: 1 },
        );
        const ways = new Set(Arr.flatMap(reached, (one) => [...one]));
        assert.deepStrictEqual([...ways].toSorted(), ["failed by itself", "waited"]);
      }),
  );
});
