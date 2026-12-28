import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";

import * as Healthcheck from "./Healthcheck.ts";

it("turns unhealthy after enough failures, and healthy on one pass", () => {
  const plan = { retries: 2 };
  const states = Arr.scan(
    [
      { passed: false, inStartPeriod: true },
      { passed: false, inStartPeriod: false },
      { passed: false, inStartPeriod: false },
      { passed: true, inStartPeriod: false },
      { passed: false, inStartPeriod: true },
    ],
    Healthcheck.STARTING,
    (state, probe) => Healthcheck.after(state, probe, plan),
  );
  assert.deepStrictEqual(
    Arr.map(states, ({ _tag: health, failing }) => `${health} ${failing}`),
    ["starting 0", "starting 0", "starting 1", "unhealthy 2", "healthy 0", "healthy 1"],
  );
});

it("reads Docker's forms of a check, and its defaults", () => {
  assert.isNull(Healthcheck.planOf(null));
  assert.isNull(Healthcheck.enabled({ Test: ["NONE"], Retries: 1 }));
  const plan = Healthcheck.planOf({ Test: ["CMD-SHELL", "true"], Interval: 0 });
  assert.deepStrictEqual(plan?.command, ["/bin/sh", "-c", "true"]);
  assert.strictEqual(plan?.retries, 3);
  assert.isTrue(Duration.Equivalence(plan?.interval ?? Duration.zero, Duration.seconds(30)));
});
