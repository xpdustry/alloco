import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import type { HostShape } from "./HostResults.ts";

const FILES = {
  containerIds: "/run/alloco-container-ids.lock",
  routingRules: "/run/alloco-routing-rules.lock",
} as const;

const RETRY = { times: 3000, schedule: Schedule.spaced("20 millis") };

export const exclusively =
  (host: Pick<HostShape, "acquireStoreLock">, what: keyof typeof FILES) =>
  <A, E, R>(use: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.andThen(
        Bounded.retry(host.acquireStoreLock(FILES[what]), {
          ...RETRY,
          while: ({ _tag }) => _tag === "LockHeld",
        }),
        use,
      ),
    );
