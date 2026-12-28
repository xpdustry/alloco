import * as TestPlanner from "@alloco/core/machines/TestPlanner.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Backup, Restore } from "./VolumeMachines.ts";

it.effect("reaches both restore verdicts and every backup recovery branch", () =>
  Effect.gen(function* () {
    const restore = yield* TestPlanner.check(Restore, {
      events: [
        { _tag: "prepare.Created", attempt: 1, at: 0 },
        { _tag: "replace.Failed", unchanged: true, attempt: 1, at: 0 },
        { _tag: "replace.Failed", unchanged: true, attempt: 2, at: 0 },
      ],
    });
    assert.deepStrictEqual(restore.problems, []);
    const backup = yield* TestPlanner.check(Backup, {
      events: [
        { _tag: "copy.Surveyed", running: false, at: 0 },
        { _tag: "store.Inspect", phase: "done", local: false, retry: false, at: 0 },
        { _tag: "store.Inspect", phase: null, local: false, retry: false, at: 0 },
        { _tag: "store.Inspect", phase: null, local: true, retry: false, at: 0 },
        { _tag: "store.Inspect", phase: "packed", local: true, retry: false, at: 0 },
      ],
    });
    assert.deepStrictEqual(backup.problems, []);
  }),
);
