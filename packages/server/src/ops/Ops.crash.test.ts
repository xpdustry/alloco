import type { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestStore from "#store/TestStore.ts";

import * as Locks from "./Locks.ts";
import { StepFailed } from "./OperationErrors.ts";
import { recoveryOf } from "./OperationLifecycle.ts";
import * as TestCrash from "./TestCrash.ts";
import { TestOperationRunner as OperationRunner } from "./TestOperationRunner.ts";
import { held, onNode, operation, registry, scene, stepStates, submit } from "./TestOps.ts";

const drive = Effect.fn("drive")(function* (admin: Principal, id: Ids.OperationId) {
  const runner = yield* OperationRunner;
  yield* runner.resumeAll;
  let resumed = yield* runner.awaitOperation(id);
  if (resumed.steps[0]?.state === "needs_attention") {
    yield* runner.recover(admin, id, "retry");
    resumed = yield* runner.awaitOperation(id);
  }
  if (resumed.steps[1]?.state === "needs_attention") {
    yield* runner.recover(admin, id, "abandon");
  }
});

const sweep = (dieAt: number | undefined) =>
  onNode((node) =>
    Effect.gen(function* () {
      let discarded = false;
      let cleaned = false;
      let ranAfterDiscard = false;
      const steps = registry({
        replace: {
          destructive: true,
          run: ({ attempt }) => {
            ranAfterDiscard ||= discarded;
            return attempt === 1 ? StepFailed.make({ reason: "interrupted" }) : Effect.void;
          },
        },
        start: {
          run: () => {
            ranAfterDiscard ||= discarded;
            return StepFailed.make({ reason: "cannot start" });
          },
          cleanup: ({ reason }) => {
            if (reason !== "abandon") return Effect.void;
            if (!discarded) {
              discarded = true;
              return StepFailed.make({ reason: "cleanup interrupted" });
            }
            cleaned = true;
            return Effect.void;
          },
        },
      });
      const crash = TestCrash.make();
      const { id, admin, paper } = yield* node.boot(
        steps,
        crash,
      )(
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const id = yield* submit(admin, paper, ["replace", "start"], { autoRun: false });
          crash.arm(dieAt);
          const finish = Effect.gen(function* () {
            yield* drive(admin, id);
            const runner = yield* OperationRunner;
            yield* runner.resumeAll;
            yield* runner.awaitOperation(id);
          });
          if (dieAt === undefined) yield* finish;
          else yield* crash.attempt(finish);
          return { id, admin, paper };
        }),
      );
      const where = `crash at commit ${dieAt ?? "none"} of ${crash.calls()}`;
      assert.strictEqual(crash.crashed(), dieAt !== undefined, where);
      yield* node.boot(steps)(
        Effect.gen(function* () {
          const runner = yield* OperationRunner;
          if (crash.crashed()) {
            const afterCrash = yield* held;
            assert.deepStrictEqual(afterCrash, [Locks.unitLock(paper)], where);
            if (!discarded) yield* drive(admin, id);
            const blocked = yield* operation(id);
            const resumed = blocked.state === "running";
            assert.deepStrictEqual(
              blocked.phase,
              {
                _tag: resumed ? "ending" : "blocked",
                failed: false,
              },
              where,
            );
            assert.deepStrictEqual(recoveryOf(blocked), resumed ? [] : ["abandon"], where);
            assert.deepStrictEqual(stepStates(blocked), ["done", "cancelled"], where);
            assert.isTrue(discarded, where);
            const afterCleanupFailure = yield* held;
            assert.deepStrictEqual(afterCleanupFailure, [Locks.unitLock(paper)], where);
            const retry = yield* Effect.flip(runner.recover(admin, id, "retry"));
            assert.strictEqual(retry._tag, "OperationNotRecoverable", where);
            yield* runner.resumeAll;
          }
          const ended = yield* runner.awaitOperation(id);
          assert.strictEqual(ended.state, "cancelled", where);
          assert.isTrue(cleaned, where);
          assert.isFalse(ranAfterDiscard, where);
          const afterEnd = yield* held;
          assert.deepStrictEqual(afterEnd, [], where);
        }),
      );
      return crash.calls();
    }),
  );

layer(TestStore.platform, { buildPerTest: true })("operation recovery", (it) => {
  it.effect("keeps the lock across every crash through retry and failed abandon cleanup", () =>
    Effect.gen(function* () {
      const commits = yield* sweep(undefined);
      assert.isAtLeast(commits, 6);
      yield* Effect.forEach(Arr.range(1, commits), sweep, { concurrency: 1, discard: true });
    }),
  );
});
