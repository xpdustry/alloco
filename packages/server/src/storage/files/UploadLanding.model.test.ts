import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { completed, Landing, phaseOf } from "./UploadLanding.ts";

interface Upload {
  readonly intent: boolean;
  readonly committed: boolean;
  readonly checkpoint: boolean;
  readonly parts: boolean;
  readonly destination: "original" | "uploaded" | "other";
  readonly writing: boolean;
}

const inspect = (upload: Upload): Upload => {
  const { intent, committed, parts, destination } = upload;
  const phase = phaseOf({ landing: intent ? 1 : 0, completed_at: committed ? 1 : null });
  if (committed) {
    assert.strictEqual(phase, "landed");
    return { ...upload, checkpoint: true };
  }
  assert.isTrue(parts);
  assert.strictEqual(phase, intent ? "landing" : "staged");
  const decision = Landing.transition(
    { _tag: phase },
    { _tag: destination === "original" ? "Allowed" : "Conflict", at: 0 },
  );
  if (destination === "original") {
    assert.strictEqual(decision._tag, "landing");
    return { ...upload, intent: true, writing: true };
  }
  const result =
    decision._tag === "compare"
      ? Landing.transition(decision, {
          _tag: destination === "uploaded" ? "Same" : "Different",
          at: 0,
        })
      : decision;
  assert.strictEqual(result._tag, intent && destination === "uploaded" ? "landed" : "refused");
  return result._tag === "landed" ? { ...upload, committed: true, checkpoint: true } : upload;
};

it("resumes a renamed upload without claiming an unrelated destination or losing staged parts", () => {
  explore<Upload>({
    initial: [
      {
        intent: false,
        committed: false,
        checkpoint: false,
        parts: true,
        destination: "original",
        writing: false,
      },
    ],
    maxStates: 50,
    *steps(upload) {
      yield ["retry completion", { ...upload, writing: false, checkpoint: false }];
      if (upload.writing) {
        if (upload.destination === "original") {
          yield ["rename", { ...upload, destination: "uploaded" }];
        } else {
          assert.strictEqual(completed("landing", 1), "landed");
          yield ["commit", { ...upload, writing: false, committed: true, checkpoint: true }];
        }
        return;
      }

      yield ["another writer stores identical bytes", { ...upload, destination: "uploaded" }];
      yield ["another writer stores different bytes", { ...upload, destination: "other" }];
      if (upload.checkpoint) yield ["remove staged parts", { ...upload, parts: false }];
      else yield ["inspect destination", inspect(upload)];
    },
    rules: {
      "cleanup requires a durable commit": ({ parts, committed }) => parts || committed,
    },
  });
});
