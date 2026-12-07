import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import { layer, QuotaGuard } from "./QuotaGuard.ts";

describe("QuotaGuard", () => {
  it.effect("says no until a probe passes, and has no verdict without a probe", () =>
    Effect.gen(function* () {
      const guard = yield* QuotaGuard;
      const pending = yield* guard.hardQuotasAllowed;
      const unprobed = yield* guard.firstVerdict;
      yield* guard.settle(false);
      const denied = yield* guard.hardQuotasAllowed;
      const deniedVerdict = yield* guard.firstVerdict;
      yield* guard.settle(true);
      const allowed = yield* guard.hardQuotasAllowed;
      assert.deepStrictEqual(
        [pending, Option.isNone(unprobed), denied, deniedVerdict, allowed],
        [false, true, false, Option.some(false), true],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("runs the registered probe once for allocations waiting together", () =>
    Effect.gen(function* () {
      const guard = yield* QuotaGuard;
      const runs = yield* Ref.make(0);
      yield* guard.probeWith(
        Effect.andThen(
          Ref.update(runs, (n) => n + 1),
          Effect.andThen(Effect.yieldNow, guard.settle(true)),
        ),
      );
      const verdicts = yield* Effect.all(
        [guard.firstVerdict, guard.firstVerdict, guard.firstVerdict],
        { concurrency: "unbounded" },
      );
      const ran = yield* Ref.get(runs);
      assert.deepStrictEqual(verdicts, [Option.some(true), Option.some(true), Option.some(true)]);
      assert.strictEqual(ran, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("leaves the verdict open when the probe cannot answer, for the next one to retry", () =>
    Effect.gen(function* () {
      const guard = yield* QuotaGuard;
      const runs = yield* Ref.make(0);
      yield* guard.probeWith(
        Effect.flatMap(
          Ref.updateAndGet(runs, (n) => n + 1),
          (n) => (n === 1 ? Effect.void : guard.settle(false)),
        ),
      );
      const failed = yield* guard.firstVerdict;
      const meanwhile = yield* guard.hardQuotasAllowed;
      const retried = yield* guard.firstVerdict;
      assert.deepStrictEqual(
        [Option.isNone(failed), meanwhile, retried],
        [true, false, Option.some(false)],
      );
    }).pipe(Effect.provide(layer)),
  );
});
