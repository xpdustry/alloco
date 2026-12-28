import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { next, type State } from "./PairingLifecycle.ts";

interface History {
  readonly code: State;
  readonly reserved: boolean;
  readonly minted: boolean;
  readonly delivered: boolean;
}

const pending = { _tag: "pending", expiresAt: 600_000 } as const;

it("reserves a pairing through minting and delivers the token only once", () => {
  explore<History>({
    initial: [{ code: pending, reserved: false, minted: false, delivered: false }],
    maxStates: 32,
    *steps(history) {
      const { code, reserved, minted, delivered } = history;
      for (const decision of ["Approve", "Deny"] as const) {
        const result = next(code, { _tag: decision, at: 0 });
        if (code._tag !== "pending") assert.strictEqual(result, code);
        else assert.strictEqual(result._tag, decision === "Approve" ? "minting" : "denied");
        yield [
          decision,
          {
            ...history,
            code: result,
            reserved: reserved || (code._tag === "pending" && decision === "Approve"),
          },
        ];
      }

      const early = next(code, { _tag: "Expire", at: code.expiresAt - 1 });
      assert.strictEqual(early, code, "the code is still valid before expiry");
      const expired = next(code, { _tag: "Expire", at: code.expiresAt });
      if (reserved) assert.strictEqual(expired, code);
      else assert.strictEqual(expired._tag, "closed");
      yield ["deadline reached", { ...history, code: expired }];

      const poll = next(code, { _tag: "Poll", at: 1 });
      const collecting = code._tag === "approved";
      if (collecting) assert.isTrue(minted && !delivered);
      if (collecting || code._tag === "denied") assert.strictEqual(poll._tag, "closed");
      else assert.strictEqual(poll, code);
      yield ["poll", { ...history, code: poll, delivered: delivered || collecting }];

      if (!reserved) return;
      for (const at of [1, 600_000, 700_000]) {
        const failed = next(code, { _tag: "Failed", at });
        assert.deepStrictEqual(failed, pending, "failed mint restores the original deadline");
        yield [`mint failed at ${at}`, { ...history, code: failed, reserved: false }];

        const approved = next(code, { _tag: "Minted", at });
        assert.isFalse(minted, "a second token was minted");
        assert.strictEqual(approved._tag, "approved");
        assert.isAtLeast(approved.expiresAt, Math.max(at + 60_000, pending.expiresAt));
        yield [`minted at ${at}`, { ...history, code: approved, reserved: false, minted: true }];
      }
    },
    rules: {
      "the code stays reserved until the mint settles": ({ code, reserved }) =>
        reserved === (code._tag === "minting"),
      "collection closes the pairing": ({ code, delivered }) =>
        !delivered || code._tag === "closed",
    },
  });
});
