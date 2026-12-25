import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";

import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import { NodeProbe } from "./NodeProbe.ts";
import { SECCOMP_GUARD_OK_LINE } from "./SeccompGuard.ts";

layer(TestStore.platform, { buildPerTest: true })("system/SeccompGuard", (it) => {
  it.effect("turns hard quotas off while the probe finds no filter, and on again after", () =>
    Effect.flatMap(Ref.make(SECCOMP_GUARD_OK_LINE), (line) =>
      TestLifecycle.world(
        () =>
          Effect.gen(function* () {
            const probe = yield* NodeProbe;
            const quotaGuard = yield* QuotaGuard;
            const seen = Effect.gen(function* () {
              const { checks } = yield* probe.runSystem;
              const byId = Record.fromEntries(
                Arr.map(checks, (check) => [check.id, check] as const),
              );
              const capabilities = yield* probe.capabilities;
              return {
                seccomp: byId["seccomp"]?.status,
                quotas: byId["project-quotas"]?.status,
                capable: Option.getOrUndefined(capabilities)?.projectQuotas,
                allowed: yield* quotaGuard.hardQuotasAllowed,
              };
            });
            const on = { seccomp: "pass", quotas: "pass", capable: true, allowed: true } as const;
            const before = yield* seen;
            assert.deepStrictEqual(before, on);
            yield* Ref.set(line, SECCOMP_GUARD_OK_LINE.replace("seccomp=2", "seccomp=0"));
            const without = yield* seen;
            assert.deepStrictEqual(without, {
              seccomp: "degraded",
              quotas: "degraded",
              capable: false,
              allowed: false,
            });
            yield* Ref.set(line, SECCOMP_GUARD_OK_LINE);
            const after = yield* seen;
            assert.deepStrictEqual(after, on);
          }),
        {
          probes: true,
          helpers: () => Effect.map(Ref.get(line), (logs) => ({ exitCode: 0, logs: `${logs}\n` })),
        },
      ),
    ),
  );
});
