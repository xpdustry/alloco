import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { StartSlot, expire, free, ready, waiting, type Slot } from "./StartSlot.ts";

interface State {
  readonly slot: Slot;
  readonly at: number;
  readonly probedAt: number | null;
  readonly readyLate: boolean;
  readonly paused: boolean;
}

const check = (before: State, at: number): State => {
  const deadline = before.paused ? 4 : 3;
  const recoveredBy = before.slot.readyBy === null ? deadline : 10;
  const { due, justLate, wakeAt, progress } = waiting(before, at, recoveredBy, 2);
  const late = at >= deadline;
  const every = late ? 30_000 : 2;
  assert.strictEqual(
    due,
    before.probedAt === null || at >= before.probedAt + every,
    "probe interval",
  );
  assert.strictEqual(justLate, late && !before.readyLate, "report delay once");
  assert.strictEqual(
    progress.slot.readyBy,
    deadline,
    "keep the original deadline plus pause credit",
  );
  assert.strictEqual(progress.slot._tag === "held", before.slot._tag === "held" && !late);
  assert.isAbove(wakeAt, at);
  if (!late) assert.isAtMost(wakeAt, deadline);
  return { ...before, ...progress, at };
};

it("respects the readiness deadline through recovery, pauses and reassignment", () => {
  explore<State>({
    initial: [
      {
        slot: { _tag: "held", readyBy: 3 },
        at: 0,
        probedAt: null,
        readyLate: false,
        paused: false,
      },
    ],
    maxStates: 250,
    *steps(state) {
      const { at, slot, paused } = state;
      if (at === 0) yield ["recover", { ...state, slot: free() }];
      if (at <= 3 && slot._tag === "held") {
        const after = expire(slot, 3);
        assert.strictEqual(after._tag === "held", paused, "only pause credit delays expiry");
        yield ["reassign at original deadline", { ...state, slot: after, at: 3 }];
      }
      if (!paused && at <= 3) {
        const after = StartSlot.transition(slot, { _tag: "Resumed", pausedMs: 1, at: at + 1 });
        assert.strictEqual(after._tag, slot._tag, "resuming cannot reclaim a slot");
        assert.strictEqual(after.readyBy, slot.readyBy === null ? null : 4);
        yield ["resume after 1 ms", { ...state, slot: after, at: at + 1, paused: true }];
      }
      for (const now of [1, 2, 3, 4, 30_001, 30_003, 30_004]) {
        if (now >= at) yield [`check at ${now} ms`, check(state, now)];
      }
    },
    rules: {
      "readiness releases the slot and stops probing": ({ slot, at }) => {
        const result = ready(slot, at);
        return result.slot._tag === "none" && result.probedAt === null && result.probeSeq === null;
      },
    },
  });
});
