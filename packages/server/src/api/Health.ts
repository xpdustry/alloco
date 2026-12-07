import { Api, NotReady, VERSION } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import * as Readiness from "#lifecycle/Readiness.ts";
import { NodeBuild } from "#system/NodeBuild.ts";

/** `healthz` reports process liveness; `readyz` probes all dependencies on every request. */
export const layer = HttpApiBuilder.group(Api, "health", (handlers) =>
  Effect.gen(function* () {
    const { buildId } = yield* NodeBuild;
    const context = yield* Effect.context<Effect.Services<typeof Readiness.check>>();
    return handlers
      .handle("healthz", () => Effect.succeed({ status: "ok" as const, version: VERSION, buildId }))
      .handle("readyz", () =>
        Effect.gen(function* () {
          const checks = yield* Readiness.check;
          const now = yield* Clock.currentTimeMillis;
          const observedAt = DateTime.makeUnsafe(now);
          const report = { version: VERSION, buildId, checks, observedAt };
          if (Readiness.isReady(checks)) return { status: "ready" as const, ...report };
          return yield* NotReady.make(report);
        }).pipe(Effect.provideContext(context)),
      );
  }),
);
