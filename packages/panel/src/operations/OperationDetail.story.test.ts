import { assert, describe, it } from "@effect/vitest";
import { Story } from "effect/ui/testing";

import type { Problem } from "../ui/problem.ts";
import { OperationDetail, OperationDetailMessage as Message } from "./OperationDetail.ts";
import { CancelOperation, RecoverOperation } from "./operationsApi.ts";
import { isStoppable, plainLog, stepToBlame } from "./operationWording.ts";
import { operationWith, stepWith } from "./TestOperations.ts";

const refused: Problem = { title: "Conflict", detail: null, requestId: null, status: 409 };
const abandoned = operationWith({ state: "cancelled" });

describe("OperationDetail", () => {
  it("runs one recovery at a time and keeps a failed abandon in its dialog", () => {
    const { closed, states } = Story.explore(
      OperationDetail,
      { operationId: abandoned.id },
      {
        messages: [
          Message.ClickedRetryStep(),
          Message.ClickedAbandon({ key: "attention" }),
          Message.RefreshedRecovery({ key: null }),
          Message.ConfirmedAbandon({ cleanup: false }),
          Message.ClosedAbandon(),
          Message.ClickedStop(),
        ],
        commands: [
          [RecoverOperation, { success: [abandoned], error: [refused] }],
          [CancelOperation, { success: [abandoned], error: [refused] }],
        ],
        invariant: ({ model, pending }) => {
          assert.strictEqual(pending.length, model.pending === null ? 0 : 1);
          if (model.problem !== null) assert.isNotNull(model.abandoning);
        },
        depth: 20,
      },
    );
    assert.isTrue(closed, String(states));
  });
});

describe("operation wording", () => {
  it("only offers to stop an operation while it packs an archive", () => {
    assert.isFalse(isStoppable(operationWith()));
    const packing = stepWith({ tag: "storage.files.archive" });
    assert.isTrue(isStoppable(operationWith({ steps: [packing] })));
    assert.isFalse(isStoppable(operationWith({ steps: [{ ...packing, state: "done" }] })));
  });

  it("puts the error on a step only when exactly one step explains it", () => {
    const failed = stepWith({ state: "failed" });
    const one = operationWith({ state: "failed", steps: [failed] });
    assert.strictEqual(stepToBlame(one), failed);
    assert.isNull(stepToBlame(operationWith({ state: "needs_attention", steps: [failed] })));
    assert.isNull(stepToBlame(operationWith({ state: "failed", steps: [failed, failed] })));
  });

  it("shows a log without its colour codes", () => {
    assert.strictEqual(plainLog("\u001b[31mfailed\u001b[0m to copy\n"), "failed to copy");
  });
});
