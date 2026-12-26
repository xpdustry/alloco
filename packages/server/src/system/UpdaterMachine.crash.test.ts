import { describe, it } from "@effect/vitest";

import { explore, sound } from "./TestUpdaterMachine.ts";

/** Some twenty thousand schedules each. */
const LONG = { timeout: 300_000 };

describe("UpdaterMachine", () => {
  it.effect("ends done or rolled back whatever two things go wrong", () => explore(sound, 2), LONG);

  it.effect(
    "rolls back no version that got ready late, whatever two things go wrong and however late the updater starts again",
    () => explore({ ...sound, candidate: "slow", restart: "late" }, 2),
    LONG,
  );

  it.effect(
    "ends rolled back whatever two things go wrong with a version that cannot start",
    () => explore({ ...sound, candidate: "broken" }, 2),
    LONG,
  );
});
