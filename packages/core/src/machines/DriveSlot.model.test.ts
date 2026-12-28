import { assert, it } from "@effect/vitest";

import { after, type Slot } from "./DriveSlot.ts";
import { explore } from "./TestStateSpace.ts";

type Token = 1 | 2;
interface State {
  readonly slot: Slot<Token> | null;
  readonly owner: Token | null;
  readonly owed: boolean;
}

it("coalesces overlapping claims without letting a stale driver take ownership", () => {
  explore<State>({
    initial: [{ slot: null, owner: null, owed: false }],
    maxStates: 5,
    *steps({ slot, owner, owed }) {
      for (const token of [1, 2] as const) {
        if (token !== owner) {
          const next = after(slot ?? undefined, "Claim", token);
          assert.strictEqual(next.drive, owner === null, "only an idle slot starts a driver");
          yield [
            `claim ${token}`,
            { slot: next.slot ?? null, owner: owner ?? token, owed: owner !== null },
          ];
        }
        for (const signal of ["Settle", "Interrupt"] as const) {
          const next = after(slot ?? undefined, signal, token);
          const repeat = token === owner && owed && signal === "Settle";
          assert.strictEqual(next.drive, repeat, "only the owner can run a pending pass");
          yield [
            `${signal} ${token}`,
            {
              slot: next.slot ?? null,
              owner: token === owner && !repeat ? null : owner,
              owed: token !== owner && owed,
            },
          ];
        }
      }
    },
    rules: {
      "the slot belongs to its driver": ({ slot, owner }) => (slot?.token ?? null) === owner,
      "a pending claim guarantees another pass": ({ slot, owed }) =>
        (slot?._tag === "queued") === owed,
    },
  });
});
