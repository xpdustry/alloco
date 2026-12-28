import { assert, it } from "@effect/vitest";

import { next } from "./EngineAvailability.ts";

const phases = [
  { phase: "offline", light: "recovering", recovered: "offline" },
  { phase: "recovering", light: "recovering", recovered: "ready" },
  { phase: "ready", light: "ready", recovered: "ready" },
] as const;

it.each(phases)(
  "requires volume adoption since the most recent disconnect from $phase",
  ({ phase, light, recovered }) => {
    assert.strictEqual(next(phase, "lost"), "offline");
    assert.strictEqual(next(phase, "full"), "recovering");
    assert.strictEqual(next(phase, "light"), light);
    assert.strictEqual(next(phase, "recovered"), recovered);
  },
);
