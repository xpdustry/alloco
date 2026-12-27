import * as TestPlanner from "@alloco/core/machines/TestPlanner.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Operation } from "./OperationLifecycle.ts";

it.effect("every lifecycle branch is reachable and ending is irreversible", () =>
  Effect.gen(function* () {
    const report = yield* TestPlanner.check(Operation, {
      events: [true, false].flatMap((value) => [
        { _tag: "ReleaseLocks", standalone: value, copied: value, at: 0 },
        { _tag: "Failed", destructive: value, at: 0 },
        { _tag: "Completed", verified: value, at: 0 },
        { _tag: "Cleaned", vacant: value, at: 0 },
      ]),
    });
    assert.deepStrictEqual(report.problems, []);
    assert.deepStrictEqual(report.holds["ending"], ["irreversible"]);
    assert.deepStrictEqual(report.holds["blocked"], ["irreversible"]);
  }),
);

it.effect("only a standalone backup with a committed copy may release locks early", () =>
  Effect.gen(function* () {
    for (const standalone of [true, false]) {
      for (const copied of [true, false]) {
        const move = yield* Operation.plan(
          { _tag: "running" },
          { _tag: "ReleaseLocks", standalone, copied, at: 0 },
        );
        assert.strictEqual(move._tag, standalone && copied ? "Moved" : "Stayed");
      }
    }
  }),
);
