import { assert, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { Topic } from "./changes.ts";
import * as CursorGate from "./CursorGate.ts";

const KEYS = ["listed", "bare"] as const;
type Key = (typeof KEYS)[number];

/** `bare` answers without a cursor. */
const READS = {
  listed: { shape: "list", group: "listed", topics: ["unit"], asked: ["prj_a"] },
  bare: { shape: "one", group: "bare", topics: ["unit", "access"], asked: ["unt_a"] },
} as const satisfies Record<Key, CursorGate.Reads>;

/** `hears` is whose answer an event puts behind, and `frees` whose refusal it can change. */
const EVENTS: ReadonlyArray<{
  readonly topic: Topic;
  readonly resource: string | null;
  readonly hears: ReadonlyArray<Key>;
  readonly frees: ReadonlyArray<Key>;
}> = [
  { topic: "unit", resource: "unt_a", hears: KEYS, frees: ["bare"] },
  { topic: "unit", resource: "unt_b", hears: KEYS, frees: [] },
  { topic: "access", resource: null, hears: ["bare"], frees: KEYS },
];

/** Every place the node can be at, in order: two boots, each with its own sequence numbers. */
const PLACES = ["a:0", "a:1", "b:0", "b:1"];

/** Deep enough for a read, a failure or refusal, a restart and the events around them. */
const DEPTH = 6;

interface Page {
  /** Where the node was when it made the answer on show, or null without one. */
  readonly shown: number | null;
  /** The latest place that the panel has heard this read must not be behind. */
  readonly due: number;
  /** The latest place at which a refusal may have been lifted. */
  readonly free: number;
  /** Where the node was when the fetch under way began. */
  readonly began: number;
  readonly was: "unread" | "answered" | "refused" | "failed" | "released";
}

interface State {
  readonly gate: CursorGate.CursorGate;
  readonly node: number;
  readonly pages: Readonly<Record<Key, Page>>;
}

type Step = readonly [name: string, next: State];

const UNREAD: Page = { shown: null, due: 0, free: 0, began: 0, was: "unread" };

const cursorAt = (place: number) => PLACES[place] ?? "";

const upTo = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

const turn = (state: State, key: Key, gate: CursorGate.CursorGate, page: Partial<Page>): State => ({
  ...state,
  gate,
  pages: { ...state.pages, [key]: { ...state.pages[key], ...page } },
});

const tell = (
  state: State,
  gate: CursorGate.CursorGate,
  place: number,
  event: { readonly hears: ReadonlyArray<Key>; readonly frees: ReadonlyArray<Key> },
) =>
  KEYS.reduce(
    (told, key) => {
      const { due, free } = told.pages[key];
      return turn(told, key, gate, {
        due: event.hears.includes(key) ? Math.max(place, due) : due,
        free: event.frees.includes(key) ? Math.max(place, free) : free,
      });
    },
    { ...state, gate },
  );

const stepsOf = function* (state: State, key: Key): Generator<Step> {
  const { gate, node, pages } = state;
  const page = pages[key];
  const [, started] = CursorGate.start(gate, key, READS[key]);
  yield [`start ${key}`, turn(state, key, started, { began: node, was: "unread" })];
  yield [`release ${key}`, turn(state, key, CursorGate.release(gate, [key]), { was: "released" })];
  const entry = gate.entries[key];
  if (page.was === "failed" && entry?.missed != null)
    yield [`retry ${key}`, turn(state, key, CursorGate.retry(gate, key, entry.missed.flight), {})];
  if (entry?.flight == null || page.was === "released") return;
  const { id } = entry.flight;
  yield [
    `fail ${key}`,
    turn(state, key, CursorGate.abandon(gate, key, id, false), { shown: null, was: "failed" }),
  ];
  for (const shown of upTo(page.began, node)) {
    const cursor = key === "bare" ? null : cursorAt(shown);
    const landed = CursorGate.land(gate, key, id, { cursor, ids: [] });
    yield [
      `land ${key} of ${cursorAt(shown)}`,
      turn(state, key, landed, { shown, was: "answered" }),
    ];
    const refused = CursorGate.abandon(gate, key, id, true);
    yield [
      `refuse ${key} at ${cursorAt(shown)}`,
      turn(state, key, refused, { shown, was: "refused" }),
    ];
  }
};

const eventsAt = function* (state: State, place: number): Generator<Step> {
  const { gate, pages } = state;
  const cursor = cursorAt(place);
  for (const event of EVENTS) {
    const { topic, resource } = event;
    const change = { topic, resource, ids: resource === null ? [] : [resource] };
    const told = CursorGate.advance(gate, cursor, change);
    for (const key of KEYS)
      if (pages[key].was === "refused" && !event.frees.includes(key))
        assert.strictEqual(told.entries[key]?.stale, gate.entries[key]?.stale, `${key} asks again`);
    yield [`${topic} event ${resource} ${cursor}`, tell(state, told, place, event)];
  }
};

const steps = function* (state: State): Generator<Step> {
  const { gate, node } = state;
  if (node < PLACES.length - 1) yield ["the node moves on", { ...state, node: node + 1 }];
  if (cursorAt(node).startsWith("a"))
    yield ["the node restarts", { ...state, node: PLACES.indexOf("b:0") }];
  for (const key of KEYS) yield* stepsOf(state, key);
  for (const place of upTo(0, node)) {
    const cursor = cursorAt(place);
    const [boot] = cursor;
    if (gate.boot === "b" && boot === "a") continue;
    yield [
      `reopen ${cursor}`,
      tell(state, CursorGate.reopen(gate, cursor), place, { hears: KEYS, frees: KEYS }),
    ];
    // The stream opens at a cursor the panel holds, and the node resets it when that is of another boot.
    const known = gate.boot ?? CursorGate.oldest(gate)?.[0] ?? boot;
    if (boot !== known) continue;
    yield* eventsAt(state, place);
  }
  // A sweep comes every 15 minutes, long after everything stale has been released.
  if (gate.queue.length === 0) yield ["sweep", { ...state, gate: CursorGate.sweep(gate) }];
};

const check = ({ gate, pages }: State) => {
  const stale = KEYS.filter((key) => gate.entries[key]?.stale === true);
  assert.sameMembers([...gate.queue], stale, "the queue is what is stale");
  for (const key of KEYS) {
    const entry = gate.entries[key];
    const { shown, due, free, was } = pages[key];
    for (const id of upTo(0, gate.flights + 1)) {
      if (id === entry?.flight?.id) continue;
      const cursor = cursorAt(PLACES.length - 1);
      assert.strictEqual(CursorGate.land(gate, key, id, { cursor, ids: [] }), gate);
      assert.strictEqual(CursorGate.abandon(gate, key, id, true), gate);
      if (id !== entry?.missed?.flight) assert.strictEqual(CursorGate.retry(gate, key, id), gate);
    }
    if (was === "released" || entry?.flight != null || entry?.stale === true) continue;
    if (was === "answered") {
      assert.ok(entry, `${key} is forgotten while it is on show`);
      assert.ok(shown !== null && shown >= due, `${key} is quiet but behind`);
    }
    if (was === "refused") assert.ok(shown !== null && shown >= free, `${key} stays refused`);
    if (was === "failed") {
      const again = CursorGate.retry(gate, key, entry?.missed?.flight ?? 0);
      assert.include(again.queue, key, `${key} failed and is never read again`);
    }
  }
};

/** Flight numbers only tell fetches apart, and a count of misses only sets a wait. */
const encodeState = Schema.encodeResult(
  Schema.fromJsonString(Schema.Unknown, {
    replacer: (name, value: unknown) =>
      typeof value === "number" && ["id", "flight", "flights", "count"].includes(name) ? 0 : value,
  }),
);
const keyOf = (state: State) => Result.getOrThrow(encodeState(state));

interface Seen {
  readonly state: State;
  readonly path: ReadonlyArray<string>;
}

it("never leaves an entry quiet behind an event, and ignores answers to replaced fetches", () => {
  const first = { gate: CursorGate.empty, node: 0, pages: { listed: UNREAD, bare: UNREAD } };
  const seen = new Map<string, Seen>([[keyOf(first), { state: first, path: [] }]]);
  for (const { state, path } of seen.values()) {
    if (path.length === DEPTH) break;
    for (const [name, next] of steps(state)) {
      const key = keyOf(next);
      if (seen.has(key)) continue;
      const taken = [...path, name];
      try {
        check(next);
      } catch (cause) {
        throw new Error(taken.join("\n"), { cause });
      }
      seen.set(key, { state: next, path: taken });
    }
  }
});
