import type * as Machine from "@alloco/core/machines/Machine.ts";
import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";

import { Deploy } from "./DeployLifecycle.ts";

interface State {
  readonly checkpoint: Machine.State<typeof Deploy>;
  readonly withdrawn: boolean;
  readonly newer: boolean;
}

const observations = pipe(
  Arr.Do,
  Arr.bind("source", () => ["same", "compatible", "edited"] as const),
  Arr.bind("undo", () => [false, true]),
  Arr.bind("action", () => ["check", "confirm", "apply"] as const),
);

const observe = (
  { checkpoint, newer, withdrawn }: State,
  { source, undo, action }: (typeof observations)[number],
) => {
  const facts = {
    newer,
    unchanged: source === "same",
    follows: source === "compatible",
    undo,
    buildError: withdrawn ? "cancelled" : null,
    at: 1,
  };
  const next = Deploy.transition(
    checkpoint,
    action === "check"
      ? { _tag: "Check", ...facts }
      : { _tag: "Save", ...facts, upToDate: action === "confirm" },
  );
  if (checkpoint._tag === "saved") {
    assert.strictEqual(next, checkpoint, "never replace a saved checkpoint");
  } else if (withdrawn || newer || source === "edited" || (source === "compatible" && undo)) {
    assert.strictEqual(next._tag, "cancelled", "withdrawn or superseded deploy");
  } else if (action === "check") {
    assert.strictEqual(next, checkpoint, "checking never saves");
  } else {
    assert.deepStrictEqual(next, { _tag: "saved", saved: true, upToDate: action === "confirm" });
  }
  return next;
};

it("keeps the first image pin and saves only a deploy still wanted at commit", () => {
  explore<State>({
    initial: [{ checkpoint: { _tag: "requested" }, withdrawn: false, newer: false }],
    maxStates: 64,
    *steps(state) {
      const { checkpoint } = state;
      if (checkpoint._tag !== "saved") yield ["withdraw build", { ...state, withdrawn: true }];
      yield ["newer deploy lands", { ...state, newer: true }];
      for (const imageDigest of ["a", "b"]) {
        const next = Deploy.transition(checkpoint, { _tag: "Pin", imageDigest, at: 0 });
        if (checkpoint._tag === "requested")
          assert.deepStrictEqual(next, { _tag: "pinned", imageDigest });
        else assert.strictEqual(next, checkpoint, "a retry keeps its pin");
        yield [`pin ${imageDigest}`, { ...state, checkpoint: next }];
      }
      if (checkpoint._tag !== "requested") {
        const next = Deploy.transition(checkpoint, { _tag: "Resolve", at: 0 });
        if (checkpoint._tag === "pinned")
          assert.deepStrictEqual(next, { _tag: "resolved", imageDigest: checkpoint.imageDigest });
        else assert.strictEqual(next, checkpoint, "resolve only once");
        yield ["resolve image user", { ...state, checkpoint: next }];
      }
      for (const observation of observations) {
        const { action, source, undo } = observation;
        if (checkpoint._tag === "requested" && action !== "check") continue;
        const next = observe(state, observation);
        if (next._tag === "saved")
          yield [
            `${action} ${source} source${undo ? " on undo" : ""}`,
            { ...state, checkpoint: next },
          ];
      }
    },
  });
});
