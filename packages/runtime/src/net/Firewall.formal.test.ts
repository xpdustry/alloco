import { explore } from "@alloco/contract/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import * as Firewall from "./Firewall.ts";
import * as Topology from "./Topology.ts";

const { markers } = Firewall.render({
  topology: Topology.empty,
  options: { installation: "test", hostPorts: [], veths: new Set() },
});

interface State {
  readonly at: "apply" | "verify" | "check";
  readonly tables: "ours" | "empty" | "other";
  readonly baseline: string | undefined;
}

const run = (verify: typeof Firewall.verified) =>
  explore<State>({
    initial: [{ at: "apply", tables: "empty", baseline: undefined }],
    maxDepth: 10,
    describe: ({ at, tables }) => `${at} with ${tables} tables`,
    next: (state) => {
      const { at, tables, baseline } = state;
      const next: State[] = [
        { ...state, tables: "empty" },
        { ...state, tables: "other" },
        { at: "apply", tables, baseline: undefined },
      ];
      if (at === "apply") return [...next, { at: "verify", tables: "ours", baseline: undefined }];
      const listed = tables === "ours" ? markers : tables === "empty" ? ["", ""] : ["old", "old"];
      const seen = verify(markers, listed);
      if (at === "verify") next.push({ at: "check", tables, baseline: seen });
      else if (baseline !== undefined && baseline === seen)
        assert.strictEqual(tables, "ours", "accepted stale rules");
      else next.push({ at: "apply", tables, baseline: undefined });
      return next;
    },
  });

it("cannot adopt a flush between apply and verification, even across a crash", () => {
  assert.throws(() => run((_, listed) => listed.join("\n")), /accepted stale rules/u);
  run(Firewall.verified);
});
