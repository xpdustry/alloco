import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { SystemBackupFailed } from "#system/Errors.ts";

import { problemsUpstream } from "./ProblemMap.ts";

describe("problem map", () => {
  it.effect("answers a failed system backup with its reason, not a bare outage", () =>
    Effect.gen(function* () {
      const detail =
        "Not enough disk space for this system backup: it needs 40 MiB, and none is usable (3.9 GiB free, 4 GiB reserved for the host). Free up space on the node and try again.";
      const answered = yield* SystemBackupFailed.make({ detail }).pipe(
        Effect.fail,
        problemsUpstream,
        Effect.flip,
      );
      assert.deepInclude(answered, { _tag: "Unavailable", service: "backup_store", detail });
    }),
  );
});
