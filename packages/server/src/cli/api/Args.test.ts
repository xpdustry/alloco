import { Access } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { budgetAxisOf, parse } from "./Args.ts";

const cpu = parse(budgetAxisOf(Access.Budget.fields.cpuMillis));
const memory = parse(budgetAxisOf(Access.Budget.fields.memoryMiB));

describe("cli/api/Args budget axes", () => {
  it.effect("reads 0 as a budget of nothing and `unlimited` as no budget", () =>
    Effect.gen(function* () {
      const read = yield* Effect.all(
        [cpu("0"), cpu("2500"), cpu("unlimited"), memory("0"), memory("unlimited")],
        { concurrency: 1 },
      );
      assert.deepStrictEqual(read, [0, 2500, null, 0, null]);
    }),
  );

  it.effect("refuses negative, fractional, malformed and out-of-range amounts", () =>
    Effect.gen(function* () {
      const typed = ["-1", "1.5", "abc", "", " ", "0x10", "1e3", "Infinity", "UNLIMITED"];
      const cpuExits = yield* Effect.forEach(typed, (each) => Effect.exit(cpu(each)), {
        concurrency: 1,
      });
      const memoryExits = yield* Effect.forEach(
        ["1e308", String(2 ** 53)],
        (each) => Effect.exit(memory(each)),
        { concurrency: 1 },
      );
      for (const exit of [...cpuExits, ...memoryExits]) assert.isTrue(Exit.isFailure(exit));
    }),
  );
});
