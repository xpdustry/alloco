import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { it } from "@effect/vitest";

import { after, STARTING, type State } from "./Healthcheck.ts";

interface History {
  readonly health: State;
  readonly warmingUp: boolean;
  readonly passedOnce: boolean;
  readonly failures: number;
}

it.each([1, 2, 3])("marks a container unhealthy after %i consecutive failures", (retries) => {
  explore<History>({
    initial: [{ health: STARTING, warmingUp: true, passedOnce: false, failures: 0 }],
    maxStates: 20,
    *steps(state) {
      const { health, warmingUp, passedOnce, failures } = state;
      if (warmingUp) yield ["start period ends", { ...state, warmingUp: false }];
      const probe = (passed: boolean) =>
        after(health, { passed, inStartPeriod: warmingUp }, { retries });
      yield ["probe passes", { ...state, health: probe(true), passedOnce: true, failures: 0 }];
      if (failures < 4) {
        yield [
          "probe fails",
          {
            ...state,
            health: probe(false),
            failures: warmingUp && !passedOnce ? 0 : failures + 1,
          },
        ];
      }
    },
    rules: {
      "only consecutive failures count": ({ health, failures }) => health.failing === failures,
      "health follows the retry threshold": ({ health, failures, passedOnce }) =>
        health._tag === (failures >= retries ? "unhealthy" : passedOnce ? "healthy" : "starting"),
    },
  });
});
