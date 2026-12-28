import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { it } from "@effect/vitest";

import { verifiedScript } from "./FirewallGeneration.ts";

const markers = ["inet-generation", "netdev-generation"] as const;

interface State {
  readonly phase: "apply" | "verify" | "check";
  readonly inet: string;
  readonly netdev: string;
  readonly baseline: string | null;
}

const listing = ({ inet, netdev }: State) => verifiedScript(markers, [inet, netdev]);

it("never adopts a partial or stale ruleset across flushes, replacement and crashes", () => {
  explore<State>({
    initial: [{ phase: "apply", inet: "", netdev: "", baseline: null }],
    maxStates: 40,
    *steps(state) {
      for (const change of ["flush", "replace"]) {
        const value = change === "flush" ? "" : "old";
        yield [`${change} inet`, { ...state, inet: value }];
        yield [`${change} netdev`, { ...state, netdev: value }];
        yield [`${change} both`, { ...state, inet: value, netdev: value }];
      }
      const restart = { ...state, phase: "apply", baseline: null } as const;
      yield ["crash", restart];
      if (state.phase === "apply") {
        yield [
          "apply both tables",
          { phase: "verify", inet: markers[0], netdev: markers[1], baseline: null },
        ];
      } else if (state.phase === "verify") {
        yield ["verify rules", { ...state, phase: "check", baseline: listing(state) ?? null }];
      } else if (state.baseline === null || state.baseline !== listing(state)) {
        yield ["reapply after drift", restart];
      }
    },
    rules: {
      "an accepted baseline still identifies both tables": (state) =>
        state.phase !== "check" ||
        state.baseline === null ||
        state.baseline !== listing(state) ||
        (state.inet === markers[0] && state.netdev === markers[1]),
    },
  });
});
