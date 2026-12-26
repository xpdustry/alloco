import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { explore, sound } from "./TestUpdaterMachine.ts";

/** Some twenty thousand schedules each. */
const LONG = { timeout: 300_000 };

describe("UpdaterMachine", () => {
  it.effect(
    "ends done or rolled back whatever two things go wrong",
    () =>
      Effect.gen(function* () {
        const runs = yield* explore(sound, 2);
        assert.strictEqual(runs, 22_314);
      }),
    LONG,
  );

  it.effect(
    "ends rolled back whatever two things go wrong with a version that cannot start",
    () =>
      Effect.gen(function* () {
        const runs = yield* explore({ ...sound, good: false }, 2);
        assert.strictEqual(runs, 21_327);
      }),
    LONG,
  );
});
