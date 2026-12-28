import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { phaseOf, settle, type Outcome } from "./BuildLifecycle.ts";

interface Build {
  readonly outcome: Outcome["outcome"] | null;
  readonly cancel_requested_at: number | null;
  readonly saved: boolean;
}

const results: ReadonlyArray<Outcome> = [
  { outcome: "succeeded", imageId: "image", imageBytes: 1 },
  { outcome: "failed", error: "failure" },
];

it("keeps the first build result and allows cancellation until the deploy is saved", () => {
  explore<Build>({
    initial: [{ outcome: null, cancel_requested_at: null, saved: false }],
    maxStates: 16,
    *steps(build) {
      if (!build.saved) yield ["cancel", { ...build, cancel_requested_at: 1 }];
      for (const proposed of results) {
        const result = settle(build, proposed, 2);
        if (build.outcome !== null) {
          assert.isNull(result, "a second result cannot overwrite the first");
          continue;
        }
        assert.isNotNull(result);
        assert.strictEqual(
          result.outcome,
          build.cancel_requested_at === null ? proposed.outcome : "cancelled",
        );
        yield [proposed.outcome, { ...build, outcome: result.outcome }];
      }
      if (phaseOf(build) === "succeeded") yield ["save deploy", { ...build, saved: true }];
    },
    rules: {
      "only wanted images land": (build) =>
        !build.saved || (build.outcome === "succeeded" && build.cancel_requested_at === null),
    },
  });
});
