import * as TestPlanner from "@alloco/core/machines/TestPlanner.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Backup, Restore } from "./VolumeMachines.ts";

it.effect("reaches both restore verdicts and every backup recovery branch", () =>
  Effect.gen(function* () {
    const restore = yield* TestPlanner.check(Restore, {
      events: [
        { _tag: "prepare.Created", attempt: 1, at: 0 },
        { _tag: "replace.Unchanged", attempt: 1, at: 0 },
        { _tag: "replace.Unchanged", attempt: 2, at: 0 },
      ],
    });
    assert.deepStrictEqual(restore.problems, []);
    const backup = yield* TestPlanner.check(Backup, {
      events: [
        { _tag: "copy.Surveyed", running: false, at: 0 },
        { _tag: "store.Inspect", done: false, packed: false, local: false, retry: false, at: 0 },
        { _tag: "store.Inspect", done: false, packed: true, local: true, retry: false, at: 0 },
      ],
    });
    assert.deepStrictEqual(backup.problems, []);
  }),
);
