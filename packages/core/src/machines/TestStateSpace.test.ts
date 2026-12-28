import { assert, it } from "@effect/vitest";

import { explore } from "./TestStateSpace.ts";

const terminal = (initial: ReadonlyArray<unknown>) =>
  explore({ initial, maxStates: 20, steps: () => [] });

it("merges equal records while keeping distinct primitive types and field boundaries", () => {
  assert.strictEqual(
    terminal([{ x: 1, y: 2 }, { y: 2, x: 1 }, 1, 1n, "1n", ["a,b"], ["a", "b"], -0, 0]),
    8,
  );
});

it("rejects state that cannot be compared as plain data", () => {
  class Hidden {
    value = 0;
  }
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const value of [
    new Map(),
    new Set(),
    new Hidden(),
    NaN,
    cycle,
    { field: undefined },
    { [Symbol()]: 1 },
  ])
    assert.throws(() => terminal([value]));
});

it("reports a shortest trace to a broken invariant", () => {
  assert.throws(
    () =>
      explore<number>({
        initial: [0],
        maxStates: 4,
        *steps(n) {
          if (n < 3) yield ["increment", n + 1];
          if (n === 0) yield ["shortcut", 3];
        },
        rules: { "below three": (n) => n < 3 },
      }),
    /below three\ninitial: 0\nshortcut: 3/u,
  );
});

it("fails on empty input, mutation and truncation", () => {
  assert.throws(() => terminal([]), /No initial states/u);
  assert.throws(
    () =>
      explore({
        initial: [{ n: 0 }],
        maxStates: 2,
        steps(state) {
          state.n++;
          return [];
        },
      }),
    /initial/u,
  );
  assert.throws(
    () => explore<number>({ initial: [0], maxStates: 2, steps: (n) => [["next", n + 1]] }),
    /Exceeded 2 states/u,
  );
});

it("checks convergence even for paths merging into an earlier seed", () => {
  const chain = {
    initial: [1, 0],
    maxStates: 3,
    steps: (n: number): Array<[string, number]> => (n < 2 ? [["next", n + 1]] : []),
  };
  assert.throws(
    () => explore({ ...chain, settleWithin: 2 }),
    /Did not settle within 2 states\ninitial: 0\nnext: 1\nnext: 2/u,
  );
  assert.strictEqual(explore({ ...chain, settleWithin: 3 }), 3);
  const loop = { ...chain, steps: (n: number): Array<[string, number]> => [["flip", 1 - n]] };
  assert.strictEqual(explore(loop), 2);
  assert.throws(() => explore({ ...loop, settleWithin: 3 }), /Cycle: flip -> flip/u);
});

it("stops a clock that advances forever at the convergence bound", () => {
  assert.throws(
    () =>
      explore<number>({
        initial: [0],
        maxStates: 60_000,
        settleWithin: 48,
        steps: (n) => [["tick", n + 1]],
      }),
    /Did not settle within 48 states[\s\S]*tick: 48$/u,
  );
});
