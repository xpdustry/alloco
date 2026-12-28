import * as TestPlanner from "@alloco/core/machines/TestPlanner.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Backup, Restore } from "./VolumeMachines.ts";

it.effect("reaches both restore verdicts and every backup recovery branch", () =>
  Effect.gen(function* () {
    const restore = yield* TestPlanner.check(Restore, {
      events: [
        { _tag: "fetched.Created", attempt: 1 },
        { _tag: "writing.Failed", unchanged: true, attempt: 1 },
        { _tag: "writing.Failed", unchanged: true, attempt: 2 },
      ],
    });
    assert.deepStrictEqual(restore.problems, []);
    const backup = yield* TestPlanner.check(Backup, {
      events: [
        { _tag: "measured.Surveyed", running: false },
        { _tag: "copied.Inspect", phase: "done", local: false, retry: false },
        { _tag: "copied.Inspect", phase: null, local: false, retry: false },
        { _tag: "copied.Inspect", phase: null, local: true, retry: false },
        { _tag: "copied.Inspect", phase: "packed", local: true, retry: false },
      ],
    });
    assert.deepStrictEqual(backup.problems, []);
  }),
);
