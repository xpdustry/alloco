import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { fresh, Restart, type RestartState } from "./Restart.ts";

const tenMinutes = 600_000;

const crash = (state: RestartState, at: number, lasted: number) => {
  const next = Restart.transition(state, { _tag: "Crash", at, lasted });
  const healthy = lasted >= tenMinutes;
  const secondLast = state.crashes.at(-2);
  const third = !healthy && secondLast !== undefined && at - secondLast < tenMinutes;
  assert.strictEqual(next._tag === "halt", third, "halt on the third recent crash");
  if (!third)
    assert.ok(
      next.due !== null && next.due > at && next.due <= at + 60_000,
      "bounded restart delay",
    );
  if (healthy) {
    assert.strictEqual(next.streak, 1, "a healthy run clears previous crashes");
    assert.strictEqual(next.due, at + 1000, "backoff starts over");
  }
  return next;
};

it("keeps crash backoff and failed starts independent through resets and retries", () => {
  explore<RestartState>({
    initial: [fresh],
    maxStates: 1000,
    *steps(state) {
      for (const reset of ["Admit", "Ran", "LostRun", "ClearDeadline"] as const) {
        const next = Restart.transition(state, { _tag: reset, at: tenMinutes });
        const clearCrashes = reset === "LostRun" || reset === "Admit";
        const clearRetries = reset === "Ran" || reset === "Admit";
        assert.deepStrictEqual(
          next,
          {
            _tag: reset === "ClearDeadline" && state._tag === "halt" ? "halt" : "open",
            due: null,
            streak: clearCrashes ? 0 : state.streak,
            crashes: clearCrashes ? [] : state.crashes,
            retries: clearRetries ? 0 : state.retries,
          },
          reset,
        );
        yield [reset, next];
      }
      if (state._tag === "halt") return;
      if (state.retries < 2) {
        const next = Restart.transition(state, { _tag: "FailedStart", at: tenMinutes });
        assert.strictEqual(next.due, tenMinutes + (state.retries === 0 ? 30_000 : 60_000));
        assert.deepStrictEqual(next.crashes, state.crashes, "a failed start is not a crash");
        assert.strictEqual(next.streak, state.streak);
        yield ["failed start", next];
      }
      if (state.streak >= 4) return;
      for (const at of [0, tenMinutes - 1, tenMinutes]) {
        if (at < (state.crashes.at(-1) ?? 0)) continue;
        yield [`short run ends at ${at}`, crash(state, at, 0)];
        yield [`healthy run ends at ${at}`, crash(state, at, tenMinutes)];
      }
    },
  });
});
