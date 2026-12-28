import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { begin, firstByte, verify, type Checkpoint } from "./BuildImage.ts";
import { settle, type Outcome } from "./BuildLifecycle.ts";

interface Receipt {
  readonly attempt: number;
  readonly saved: typeof Checkpoint.Type | null;
  readonly active: boolean;
  readonly pipe: "unprepared" | "ready" | "consumed";
  readonly cancelled: boolean;
  readonly outcome: Outcome["outcome"] | null;
}

const resume = (receipt: Receipt): Receipt => {
  const { attempt, saved, pipe } = receipt;
  const decision = begin(saved ?? undefined, attempt);
  if (pipe === "consumed") {
    assert.strictEqual(decision, "lost");
    return { ...receipt, outcome: "failed" };
  }
  assert.strictEqual(decision, pipe === "ready" ? "expected" : "prepare");
  return { ...receipt, active: true, pipe: "ready", saved: { attempt, image: "expected" } };
};

it("reuses a prepared cache but never rereads a consumed pipe after a restart", () => {
  explore<Receipt>({
    initial: [
      {
        attempt: 1,
        saved: null,
        active: false,
        pipe: "unprepared",
        cancelled: false,
        outcome: null,
      },
    ],
    maxStates: 100,
    *steps(receipt) {
      const { attempt, active, pipe, cancelled, outcome } = receipt;
      if (outcome !== null) return;
      yield ["cancel", { ...receipt, cancelled: true }];
      if (!active) {
        if (attempt === 1) yield ["retry", { ...receipt, attempt: 2, pipe: "unprepared" }];
        if (cancelled) return;
        yield ["begin or resume", resume(receipt)];
        return;
      }

      yield ["restart node", { ...receipt, active: false }];
      if (pipe === "ready") {
        yield ["receive first byte", { ...receipt, saved: firstByte(attempt), pipe: "consumed" }];
      }
      for (const digest of ["a", "b"]) {
        const loaded = verify(pipe === "consumed" ? 1 : 0, "a", digest);
        const result = settle({ outcome, cancel_requested_at: cancelled ? 1 : null }, loaded, 2);
        const verified = pipe === "consumed" && digest === "a";
        assert.isNotNull(result);
        assert.strictEqual(
          result.outcome,
          cancelled ? "cancelled" : verified ? "succeeded" : "failed",
        );
        yield [`load image ${digest}`, { ...receipt, outcome: result.outcome, active: false }];
      }
    },
    rules: {
      "a consumed pipe has a durable first-byte checkpoint": ({ pipe, saved, attempt }) =>
        pipe !== "consumed" || (saved?.attempt === attempt && saved.image === "arriving"),
    },
  });
});
