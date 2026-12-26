import { describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";

import { explore, type Knobs, sound } from "./TestUpdaterMachine.ts";

/** Some twenty thousand schedules for each world, a part of them in each test. */
const PARTS = 12;
const parts = Arr.range(0, PARTS - 1);
const twoFaults = (knobs: Knobs) => (index: number) => explore(knobs, 2, { index, of: PARTS });

describe("UpdaterMachine", () => {
  it.effect.each(parts)(
    "ends done or rolled back whatever two things go wrong, part %i",
    twoFaults(sound),
  );

  it.effect.each(parts)(
    "rolls back no version that got ready late, whatever two things go wrong and however late the updater starts again, part %i",
    twoFaults({ ...sound, candidate: "slow", restart: "late" }),
  );

  it.effect.each(parts)(
    "ends rolled back whatever two things go wrong with a version that cannot start, part %i",
    twoFaults({ ...sound, candidate: "broken" }),
  );
});
