import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { StartSlot, free, afterPass, type Slot } from "./StartSlot.ts";

interface State {
  readonly slot: Slot;
  readonly seen: Slot | null;
}

const committed = (seen: Slot, planned: Slot, current: Slot) => {
  const result = afterPass(seen, planned, current);
  if (seen._tag === "queued" && planned._tag === "queued" && current._tag === "held") {
    assert.deepStrictEqual(result, { _tag: "held", readyBy: 3 }, "keep a concurrent grant");
  } else if (planned._tag === "held" && current._tag === "none") {
    assert.deepStrictEqual(
      result,
      { _tag: "none", readyBy: planned.readyBy },
      "do not reclaim a released slot",
    );
  } else {
    assert.deepStrictEqual(result, planned, "apply the pass");
  }
  return { slot: result, seen: null };
};

it("preserves grants and releases racing a reconciler pass", () => {
  explore<State>({
    initial: [{ slot: free(), seen: null }],
    maxStates: 100,
    *steps({ slot, seen }) {
      yield ["grant", { slot: StartSlot.transition(slot, { _tag: "Grant", at: 1 }), seen }];
      yield ["release", { slot: StartSlot.transition(slot, { _tag: "Release" }), seen }];
      if (seen === null) {
        yield ["begin pass", { slot, seen: slot }];
        return;
      }
      yield ["keep", committed(seen, seen, slot)];
      const stopped = committed(seen, free(), slot);
      assert.deepStrictEqual(stopped.slot, { _tag: "none", readyBy: null });
      yield ["stop", stopped];
      const queued = StartSlot.transition(seen, { _tag: "Queue", withinMs: 2 });
      yield ["Queue", committed(seen, queued, slot)];
      const started = StartSlot.transition(seen, { _tag: "Start", withinMs: 2, at: 2 });
      yield ["Start", committed(seen, started, slot)];
    },
  });
});
