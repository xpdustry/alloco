import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";

import type { Change, Topic } from "./changes.ts";
import * as CursorGate from "./CursorGate.ts";

const list = {
  shape: "list",
  group: "lists",
  topics: ["unit"],
  asked: [],
} as const satisfies CursorGate.Reads;
const part = { ...list, shape: "partition", group: "parts" } as const satisfies CursorGate.Reads;
const one = { ...list, shape: "one", group: "ones" } as const satisfies CursorGate.Reads;

const about = (topic: Topic, ...ids: ReadonlyArray<string>): Change => ({
  topic,
  ids,
  resource: ids[0] ?? null,
});

const load = (
  gate: CursorGate.CursorGate,
  key: string,
  reads: CursorGate.Reads,
  cursor: string,
  ids: ReadonlyArray<string>,
) => {
  const [flight, started] = CursorGate.start(gate, key, reads);
  return CursorGate.land(started, key, flight, { cursor, ids });
};

describe("CursorGate", () => {
  it("refetches a first list read before an event that only a loaded resource names", () => {
    const detail = load(CursorGate.empty, "unit", one, "a:1", ["unt_1"]);
    const [flight, loading] = CursorGate.start(detail, "units", list);
    const moved = CursorGate.advance(loading, "a:5", about("unit", "unt_1"));
    assert.deepStrictEqual(moved.queue, ["unit"], "a fetch under way is not cut off");
    const landed = CursorGate.land(moved, "units", flight, { cursor: "a:4", ids: ["unt_1"] });
    assert.deepStrictEqual(landed.queue, ["unit", "units"]);
  });

  it("refetches an unread list although another list names the resource", () => {
    const known = load(CursorGate.empty, "old", list, "a:1", ["unt_1"]);
    const [flight, loading] = CursorGate.start(known, "new", list);
    const moved = CursorGate.advance(loading, "a:5", about("unit", "unt_1"));
    const landed = CursorGate.land(moved, "new", flight, { cursor: "a:4", ids: ["unt_1"] });
    assert.deepStrictEqual(landed.queue, ["old", "new"]);
  });

  it("refetches a first detail read before an event that only a loaded list names", () => {
    const listed = load(CursorGate.empty, "units", part, "a:1", ["unt_1"]);
    const [flight, loading] = CursorGate.start(listed, "unit", one);
    const moved = CursorGate.advance(loading, "a:5", about("unit", "unt_1"));
    const landed = CursorGate.land(moved, "unit", flight, { cursor: "a:4", ids: ["unt_1"] });
    assert.deepStrictEqual(landed.queue, ["units", "unit"]);
  });

  it("asks every other list on a topic although one of them names the resource", () => {
    const units = load(CursorGate.empty, "units", part, "a:1", ["unt_1"]);
    const others = load(units, "more units", part, "a:1", ["unt_2"]);
    const gate = load(others, "operations", list, "a:1", ["op_1"]);
    const moved = CursorGate.advance(gate, "a:2", about("unit", "op_2", "unt_1"));
    assert.deepStrictEqual(moved.queue, ["units", "operations"]);
  });

  it("asks every partition about a resource that none of them names", () => {
    const lists = load(load(CursorGate.empty, "a", part, "a:1", ["unt_1"]), "b", part, "a:1", [
      "unt_2",
    ]);
    const detail = load(lists, "unit", one, "a:1", ["unt_3"]);
    const created = CursorGate.advance(detail, "a:2", about("unit", "unt_3"));
    assert.deepStrictEqual(created.queue, ["a", "b", "unit"]);
    const other = CursorGate.advance(detail, "a:2", about("unit", "unt_1"));
    assert.deepStrictEqual(other.queue, ["a"]);
  });

  it("leaves a query alone when an event is about nothing it shows", () => {
    const gate = load(CursorGate.empty, "units", list, "a:1", ["unt_1"]);
    assert.deepStrictEqual(CursorGate.advance(gate, "a:2", about("alert", "unt_1")).queue, []);
    const everything = { topic: "everything", ids: [], resource: null } as const;
    assert.deepStrictEqual(CursorGate.advance(gate, "a:2", everything).queue, ["units"]);
  });

  it("never lowers a floor when an older reset of the same boot comes in late", () => {
    const gate = CursorGate.advance(
      load(CursorGate.empty, "units", list, "a:1", ["unt_1"]),
      "a:9",
      about("unit", "unt_1"),
    );
    const reset = CursorGate.reopen(CursorGate.reopen(gate, "a:12"), "a:4");
    const [flight, started] = CursorGate.start(reset, "units", list);
    const old = CursorGate.land(started, "units", flight, { cursor: "a:11", ids: ["unt_1"] });
    assert.deepStrictEqual(old.queue, ["units"], "a snapshot from before the reset is stale");
  });

  it("ignores a reset and an event from a boot the node has left", () => {
    const gate = CursorGate.reopen(
      CursorGate.reopen(load(CursorGate.empty, "units", list, "a:1", ["unt_1"]), "a:2"),
      "b:3",
    );
    const fresh = load(gate, "units", list, "b:3", ["unt_1"]);
    assert.strictEqual(CursorGate.reopen(fresh, "a:50"), fresh);
    assert.strictEqual(CursorGate.advance(fresh, "a:50", about("unit", "unt_1")), fresh);
  });

  it("refetches a snapshot of an old boot that lands after the node restarted", () => {
    const gate = load(CursorGate.empty, "me", one, "a:1", ["per_1"]);
    const [flight, loading] = CursorGate.start(gate, "units", list);
    const landed = CursorGate.land(CursorGate.reopen(loading, "b:0"), "units", flight, {
      cursor: "a:7",
      ids: ["unt_1"],
    });
    assert.deepStrictEqual(landed.queue, ["me", "units"]);
  });

  it("opens the stream where the older of two boots was read", () => {
    const older = load(CursorGate.empty, "me", one, "a:40", ["per_1"]);
    assert.strictEqual(CursorGate.oldest(load(older, "units", list, "a:30", [])), "a:30");
    assert.strictEqual(CursorGate.oldest(load(older, "units", list, "b:2", [])), "a:40");
  });

  it("puts an entry that goes stale again behind those that still wait", () => {
    const keys = ["a", "b", "c"];
    const stale = CursorGate.reopen(
      Arr.reduce(keys, CursorGate.empty, (gate, key) => load(gate, key, list, "a:1", [key])),
      "a:2",
    );
    assert.deepStrictEqual(stale.queue, keys);
    const again = CursorGate.advance(
      load(CursorGate.release(stale, ["a"]), "a", list, "a:2", ["a"]),
      "a:3",
      about("unit", "a"),
    );
    assert.deepStrictEqual(again.queue, ["b", "c", "a"]);
  });

  it("forgets an entry the cache no longer asks for, and keeps one it does", () => {
    const gate = load(load(CursorGate.empty, "gone", list, "a:1", []), "watched", list, "a:1", []);
    const asked = CursorGate.sweep(CursorGate.sweep(gate));
    assert.deepStrictEqual(asked.queue, ["gone", "watched"]);
    const refetched = load(CursorGate.release(asked, asked.queue), "watched", list, "a:1", []);
    assert.deepStrictEqual(Object.keys(CursorGate.sweep(refetched).entries), ["watched"]);
  });

  it("ignores what a replaced fetch brings", () => {
    const [first, started] = CursorGate.start(CursorGate.empty, "units", list);
    const [second, two] = CursorGate.start(started, "units", list);
    const late = CursorGate.land(two, "units", first, { cursor: "a:1", ids: [] });
    assert.deepStrictEqual(late.entries, two.entries);
    assert.strictEqual(CursorGate.abandon(two, "units", first, false), two);
    const failed = CursorGate.abandon(two, "units", second, false);
    assert.deepStrictEqual(CursorGate.retryUnread(failed).queue, ["units"]);
  });

  it("takes a snapshot without a cursor for as new as the node was when its fetch began", () => {
    const me = load(CursorGate.empty, "me", one, "a:3", ["per_1"]);
    const [flight, loading] = CursorGate.start(me, "roots", one);
    const bare = { cursor: null, ids: ["unt_1"] };
    assert.deepStrictEqual(CursorGate.land(loading, "roots", flight, bare).queue, []);
    const moved = CursorGate.advance(loading, "a:4", about("unit", "unt_1"));
    const landed = CursorGate.land(moved, "roots", flight, bare);
    assert.include(landed.queue, "roots");
  });

  it("refetches a snapshot without a cursor when an event passed its fetch before any cursor", () => {
    const [flight, loading] = CursorGate.start(CursorGate.empty, "roots", one);
    const bare = { cursor: null, ids: ["unt_1"] };
    const moved = CursorGate.advance(loading, "a:4", about("unit", "unt_1"));
    const during = CursorGate.land(moved, "roots", flight, bare);
    assert.deepStrictEqual(during.queue, ["roots"], "the event came before the answer");
    const landed = CursorGate.land(loading, "roots", flight, bare);
    const after = CursorGate.advance(landed, "a:4", about("unit", "unt_1"));
    assert.deepStrictEqual(after.queue, ["roots"], "the event came after the answer");
  });

  const checks = { ...list, group: "checks", topics: ["access"] } as const;

  it("refetches batched checks when any batch was read before a rights change", () => {
    for (const cursors of [
      ["boot:11", "boot:10"],
      ["boot:10", "boot:11"],
    ]) {
      const [flight, loading] = CursorGate.start(CursorGate.empty, "checks", checks);
      const moved = CursorGate.advance(loading, "boot:11", about("access"));
      const cursor = CursorGate.commonCursor(cursors);
      assert.strictEqual(cursor, "boot:10");
      const landed = CursorGate.land(moved, "checks", flight, { cursor, ids: [] });
      assert.deepStrictEqual(landed.queue, ["checks"]);
    }
  });

  it("refetches batched checks that span a restart once the new boot is seen", () => {
    const cursor = CursorGate.commonCursor(["a:11", "b:1"]);
    assert.isNull(cursor);
    const known = CursorGate.reopen(CursorGate.empty, "a:10");
    const [flight, loading] = CursorGate.start(known, "checks", checks);
    const answer = { cursor, ids: [] };
    const after = CursorGate.reopen(CursorGate.land(loading, "checks", flight, answer), "b:2");
    assert.deepStrictEqual(after.queue, ["checks"], "the node reopens after the answer");
    const during = CursorGate.land(CursorGate.reopen(loading, "b:2"), "checks", flight, answer);
    assert.deepStrictEqual(during.queue, ["checks"], "the node reopens before the answer");
  });

  it("covers no batches, or one it cannot read, with no cursor", () => {
    assert.isNull(CursorGate.commonCursor([]));
    assert.isNull(CursorGate.commonCursor(["a:1", "unreadable"]));
  });
});
