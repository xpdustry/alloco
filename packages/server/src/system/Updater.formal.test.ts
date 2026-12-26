/**
 * containerd may start a container once more after the updater stopped it, from labels it read
 * before, and nothing bounds when. Here it does so at each call that a real `Updater.run` makes,
 * and the container boots through the real `BootGuard` and store lock. `Updater.crash.test.ts` also
 * kills and resumes the updater.
 */
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";

import { layerFrom, rollsBack, template } from "./TestUpdater.ts";

const worldFrom = (from: string) => Layer.merge(layerFrom(from), TestClock.layer());

it.effect.each([
  { who: "candidate", undoes: 0 },
  { who: "candidate", undoes: 1 },
  { who: "candidate", undoes: 17, every: 7 },
  { who: "old", undoes: 0 },
  { who: "old", undoes: 17, every: 7 },
] as const)("rolls back whenever containerd starts a stopped node again: %j", (late) =>
  Effect.gen(function* () {
    const from = yield* template;
    const { calls } = yield* Effect.provide(rollsBack({}), worldFrom(from));
    assert.isAbove(calls, 30);
    yield* Effect.forEach(
      Arr.range(1, calls),
      (atCall) => Effect.provide(rollsBack({ lateStart: { ...late, atCall } }), worldFrom(from)),
      { concurrency: 8, discard: true },
    );
  }).pipe(Effect.provide(TestStore.platform)),
);
