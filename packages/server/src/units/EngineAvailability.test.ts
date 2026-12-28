import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";

import { type Event, next, type Phase } from "./EngineAvailability.ts";

const after = (events: ReadonlyArray<Event>, from: Phase = "offline") =>
  Arr.reduce(events, from, next);

it("is ready only once a full pass since the engine came back recorded its volumes", () => {
  assert.strictEqual(after(["full"]), "recovering");
  assert.strictEqual(after(["full", "recovered"]), "ready");
  assert.strictEqual(after(["recovered"]), "offline", "no pass reached the engine");
  assert.strictEqual(after(["full", "lost", "recovered"]), "offline", "lost during recovery");
  assert.strictEqual(after(["full", "recovered", "full"]), "recovering");
  assert.strictEqual(after(["lost"], "ready"), "offline");
});
