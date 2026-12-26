import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";

import { type Event, next, type Phase } from "./EnginePhase.ts";

const after = (events: ReadonlyArray<Event>, from: Phase = "offline") =>
  Arr.reduce(events, from, next);

it("is ready only once a full pass since the engine came back recorded its volumes", () => {
  assert.strictEqual(after(["answered"]), "recovering");
  assert.strictEqual(after(["answered", "recovered"]), "ready");
  assert.strictEqual(after(["recovered"]), "offline", "no pass reached the engine");
  assert.strictEqual(after(["answered", "lost", "recovered"]), "offline", "lost during recovery");
  assert.strictEqual(after(["answered", "recovered", "answered"]), "recovering");
  assert.strictEqual(after(["lost"], "ready"), "offline");
});
