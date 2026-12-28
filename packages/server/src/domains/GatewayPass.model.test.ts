import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { next, type Observation } from "./GatewayPass.ts";

it("lifts gateway fences only on fresh evidence from the current pass", () => {
  const count = explore<Observation>({
    initial: [{ _tag: "stale" }],
    maxStates: 4,
    *steps(pass) {
      const current = pass._tag !== "stale";
      const begin = next(pass, { _tag: "Begin", at: 0 });
      assert.strictEqual(begin._tag, "unknown", "a new pass starts without evidence");
      yield ["begin", begin];

      const restart = next(pass, { _tag: "Restart", at: 0 });
      assert.strictEqual(restart._tag, "stale", "a restart invalidates the whole pass");
      yield ["restart", restart];

      const consumed = next(pass, { _tag: "Consumed", at: 0 });
      assert.strictEqual(consumed._tag, current ? "unknown" : "stale", "evidence is single-use");
      yield ["consume read", consumed];

      for (const config of ["route", null] as const) {
        const read = next(pass, { _tag: "Read", at: 0, config });
        assert.deepStrictEqual(read, current ? { _tag: "observed", config } : pass);
        yield [config === null ? "read empty config" : "read route", read];
      }

      const refused = next(pass, { _tag: "Load", at: 0, refused: true });
      assert.strictEqual(refused, pass, "a refusal leaves the previous config in place");
      yield ["load refused", refused];

      const loaded = next(pass, { _tag: "Load", at: 0, refused: false });
      assert.strictEqual(loaded._tag, current ? "unknown" : "stale", "a load invalidates the read");
      yield ["load accepted", loaded];
    },
  });
  assert.strictEqual(count, 4);
});
