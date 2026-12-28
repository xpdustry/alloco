import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { next, saved, type Release } from "./GatewayRelease.ts";

it("keeps the previous config until the log release or its rollback is confirmed", () => {
  const original = saved({ hash: "original", step: "temporary" });
  const count = explore<Release>({
    initial: [original],
    maxStates: 3,
    *steps(release) {
      if (release._tag !== "clear") yield ["restart with the saved config", original];

      const refused = next(release, { _tag: "Refused", at: 0 });
      assert.deepStrictEqual(
        refused,
        release._tag === "clear" ? release : { _tag: "rollback", hash: "original" },
      );
      yield ["replacement refused", refused];

      const rollback = release._tag === "rollback";
      const restored = next(release, { _tag: "Restored", at: 0 });
      assert.strictEqual(restored._tag, rollback ? "clear" : release._tag);
      yield ["restore confirmed", restored];

      for (const running of ["temporary", "original", "replacement", null]) {
        const read = next(release, { _tag: "Seen", running, at: 0 });
        const confirmed = rollback ? running === "original" : running !== "temporary";
        assert.deepStrictEqual(read, confirmed ? { _tag: "clear" } : release);
        yield [`read ${running ?? "empty"} config`, read];
      }
    },
  });
  assert.strictEqual(count, 3);
});
