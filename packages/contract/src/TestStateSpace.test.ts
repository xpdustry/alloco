import { assert, describe, it } from "@effect/vitest";

import { explore } from "./TestStateSpace.ts";

const counting = (next: (n: number) => ReadonlyArray<number>) => ({
  initial: [0],
  next,
  describe: (n: number) => `at ${n}`,
  maxDepth: 5,
});

describe("explore", () => {
  it("counts each reachable state once and tells a bigint from a number", () => {
    const states = explore<{ readonly at: number | bigint | string }>({
      initial: [{ at: 1 }, { at: 1n }, { at: "1" }, { at: "1n" }, { at: "n1" }, { at: 1n }],
      next: ({ at }) => [{ at }],
      describe: ({ at }) => String(at),
      maxDepth: 1,
    });
    assert.strictEqual(states, 5);
  });

  it("shows the shortest trace to a failure", () => {
    const space = counting((n) => {
      assert.notStrictEqual(n, 4, "reached four");
      return [n + 1, n + 2];
    });
    assert.throws(() => explore(space), /^reached four[^\n]*\nat 0\nat 2\nat 4$/u);
  });

  it("fails past its depth instead of dropping states", () => {
    assert.throws(() => explore(counting((n) => [n + 1])), /within 5 states\nat 0\n[^]*\nat 5$/u);
  });

  it("finds a cycle only when asked to", () => {
    const space = counting((n) => [n === 2 ? 1 : n + 1]);
    assert.strictEqual(explore(space), 3);
    assert.throws(
      () => explore({ ...space, acyclic: true }),
      "cycle after\nat 0\nat 1\nthrough\nat 1\nat 2\nat 1",
    );
  });
});
