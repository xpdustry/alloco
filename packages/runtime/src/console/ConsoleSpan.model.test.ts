import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { after, type Phase } from "./ConsoleSpan.ts";

interface Span {
  readonly phase: Phase;
  readonly attached: boolean;
  readonly accepting: boolean;
}

it("closes stdin before finalizing a console span and publishes its line bounds once", () => {
  explore<Span>({
    initial: [{ phase: "drained", attached: false, accepting: false }],
    maxStates: 3,
    *steps({ phase, attached }) {
      if (!attached) {
        yield ["attach", { phase: after(phase, "Open"), attached: true, accepting: true }];
      }
      yield ["close stdin", { phase: after(phase, "Close"), attached, accepting: false }];
      // The pump and its owner can both finalize, even when the pump never started.
      const drained = after(phase, "Drain");
      assert.strictEqual(drained !== phase, attached, "only the first drain publishes line bounds");
      yield ["drain", { phase: drained, attached: false, accepting: false }];
    },
    rules: {
      "stdin is open only while reading": ({ phase, accepting }) =>
        accepting === (phase === "reading"),
      "only a drained span can be reused": ({ phase, attached }) =>
        attached === (phase !== "drained"),
    },
  });
});
