import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { armed, next, type Budget } from "./GatewayRestarts.ts";

interface History {
  readonly budget: Budget;
  readonly claims: number;
}

const minute = 60_000;
const waits = [2, 2, 4, 8] as const;

it("charges only claimed restarts and suspends the fourth attempt", () => {
  explore<History>({
    initial: [{ budget: armed, claims: 0 }],
    maxStates: 16,
    *steps({ budget, claims }) {
      for (const minutes of [1, 2, 4, 8]) {
        const at = minutes * minute;
        const proposal = next(budget, { _tag: "Silent", at, since: 0, previous: 0 });
        const delay = waits[claims];
        assert.isDefined(delay);
        if (budget._tag === "held" || minutes < delay) {
          assert.strictEqual(proposal, budget, `no restart after ${minutes} minutes`);
        } else if (claims === 3) {
          assert.deepStrictEqual(proposal, { _tag: "held", since: at });
          yield ["exhaust budget", { budget: proposal, claims }];
        } else {
          assert.deepStrictEqual(proposal, { _tag: "armed", inRow: claims + 1 });
          yield [
            `claim restart after ${minutes} minutes`,
            { budget: proposal, claims: claims + 1 },
          ];
        }
      }
      for (const minutes of [1, 14, 15]) {
        const proposal = next(budget, { _tag: "Answered", at: minutes * minute, since: 0 });
        if (minutes < 15 || claims === 0) assert.strictEqual(proposal, budget);
        yield [
          `answered for ${minutes} minutes`,
          { budget: proposal, claims: minutes === 15 ? 0 : claims },
        ];
      }
      yield ["sync without claiming a restart", { budget: armed, claims: 0 }];
      yield [
        "sync and claim",
        {
          budget: next(budget, { _tag: "Sync", at: 0 }),
          claims: budget._tag === "held" ? 1 : 0,
        },
      ];
    },
    rules: {
      "the budget matches claimed restarts": ({ budget, claims }) =>
        budget._tag === "held" ? claims === 3 : budget.inRow === claims && claims <= 3,
    },
  });
});
