import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { updaterOf } from "./updater-manifest.mjs";

const release = (oldestUpdater, version) => ({
  release: JSON.stringify({ oldestUpdater }),
  machines: JSON.stringify({ machines: [{ id: "Updater", version }] }),
});
const none = { release: undefined, machines: undefined };

await NodeTest.test("names no updater until one is broken", () => {
  NodeAssert.equal(updaterOf(release(null, 1), none), undefined);
});

await NodeTest.test("repeats the oldest updater in every later release", () => {
  const named = { oldest: "2027.1.10", format: 1 };
  NodeAssert.deepEqual(updaterOf(release("2027.1.10", 1), release(null, 1)), named);
  NodeAssert.deepEqual(updaterOf(release("2027.1.10", 2), release("2027.1.10", 1)), {
    ...named,
    format: 2,
  });
  NodeAssert.throws(() => updaterOf(release(null, 1), release("2027.1.10", 1)), /lowers/u);
  NodeAssert.throws(() => updaterOf(release("2027.1.9", 1), release("2027.1.10", 1)), /lowers/u);
});

await NodeTest.test("refuses a fix release with another format", () => {
  NodeAssert.throws(
    () => updaterOf(release("2027.1.10", 2), release(null, 1)),
    /with format 1 first/u,
  );
});
