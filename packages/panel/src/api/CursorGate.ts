import { Events } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Record from "effect/Record";

import type { Change, Topic } from "./changes.ts";

interface Position {
  readonly bootEpoch: string;
  readonly eventSeq: number;
}

export interface Reads {
  readonly shape: "list" | "partition" | "one";
  readonly group: string;
  readonly topics: ReadonlyArray<Topic>;
  /** Reads again only for events that name one of its ids. */
  readonly exact?: true;
  /** What the request names, which is all a refused read is known to be about. */
  readonly asked: ReadonlyArray<string>;
}

interface Landed extends Position {
  readonly flight: number;
}

interface Entry extends Reads {
  readonly ids: ReadonlyArray<string> | null;
  readonly landed: Landed | null;
  readonly floor: Position | null;
  readonly flight: {
    readonly id: number;
    readonly head: Position | null;
    readonly passed: boolean;
    /** An event came in that can change a refusal. */
    readonly freed: boolean;
  } | null;
  readonly missed: { readonly flight: number; readonly count: number } | null;
  /** Settled at no known position, so any event about it makes it stale. */
  readonly blind: boolean;
  readonly refused: boolean;
  readonly stale: boolean;
  readonly sweeps: number;
}

export interface CursorGate {
  readonly entries: Record.ReadonlyRecord<string, Entry>;
  readonly queue: ReadonlyArray<string>;
  readonly head: Position | null;
  readonly boot: string | null;
  readonly pastBoots: ReadonlyArray<string>;
  readonly flights: number;
}

export const empty: CursorGate = {
  entries: {},
  queue: [],
  head: null,
  boot: null,
  pastBoots: [],
  flights: 0,
};

const position = (cursor: string): Position | null => Events.parseCursor(cursor) ?? null;

const behind = (landed: Position | null, floor: Position | null) =>
  landed !== null &&
  floor !== null &&
  landed.bootEpoch === floor.bootEpoch &&
  landed.eventSeq < floor.eventSeq;

/** The cursor that covers several reads of one snapshot, or null where no single one does. */
export const commonCursor = (cursors: ReadonlyArray<string>): string | null => {
  const positions = Arr.filter(Arr.map(cursors, position), (at) => at !== null);
  if (positions.length < cursors.length || !Arr.isReadonlyArrayNonEmpty(positions)) return null;
  const [{ bootEpoch }] = positions;
  return positions.every((at) => at.bootEpoch === bootEpoch)
    ? Events.formatCursor(bootEpoch, Math.min(...positions.map(({ eventSeq }) => eventSeq)))
    : null;
};

const latest = (a: Position | null, b: Position) =>
  a !== null && a.bootEpoch === b.bootEpoch && a.eventSeq > b.eventSeq ? a : b;

/** Sequence numbers restart with each boot, so they cannot order positions from two boots. */
const fromOtherBoot = ({ landed }: Entry, { bootEpoch }: Position) =>
  landed !== null && landed.bootEpoch !== bootEpoch;

const settled = (entry: Entry): Entry => ({
  ...entry,
  stale: entry.flight === null && (entry.stale || behind(entry.landed, entry.floor)),
});

const mayFree = (entry: Entry, { topic, resource }: Change) =>
  topic === "everything" ||
  topic === "access" ||
  (resource !== null && entry.topics.includes(topic) && entry.asked.includes(resource));

const freed = (entry: Entry): Entry => ({
  ...entry,
  flight: entry.flight === null ? null : { ...entry.flight, freed: true },
  stale: entry.stale || entry.refused,
});

const struck = (entry: Entry, at: Position): Entry =>
  settled({
    ...entry,
    floor: latest(entry.floor, at),
    flight: entry.flight === null ? null : { ...entry.flight, passed: true },
    stale: entry.stale || entry.blind || fromOtherBoot(entry, at),
  });

const withEntries = (gate: CursorGate, entries: CursorGate["entries"]): CursorGate => {
  const waiting = Arr.filter(gate.queue, (key) => entries[key]?.stale === true);
  const added = Arr.filter(
    Record.keys(entries),
    (key) => entries[key]?.stale === true && !waiting.includes(key),
  );
  return { ...gate, entries, queue: [...waiting, ...added] };
};

const put = (gate: CursorGate, key: string, entry: Entry) =>
  withEntries(gate, { ...gate.entries, [key]: entry });

const mapEntries = (gate: CursorGate, f: (entry: Entry, key: string) => Entry) =>
  withEntries(gate, Record.map(gate.entries, f));

const reach = (gate: CursorGate, at: Position): CursorGate | null => {
  const { bootEpoch } = at;
  if (gate.pastBoots.includes(bootEpoch)) return null;
  const reached = { ...gate, boot: bootEpoch, head: latest(gate.head, at) };
  if (gate.boot === null || gate.boot === bootEpoch) return reached;
  return { ...reached, pastBoots: [...gate.pastBoots, gate.boot] };
};

export const start = (gate: CursorGate, key: string, reads: Reads): [number, CursorGate] => {
  const id = gate.flights + 1;
  const known = gate.entries[key];
  const entry: Entry = {
    shape: reads.shape,
    group: reads.group,
    topics: reads.topics,
    asked: reads.asked,
    ...(reads.exact === true ? { exact: reads.exact } : {}),
    ids: known?.ids ?? null,
    landed: known?.landed ?? null,
    floor: known?.floor ?? null,
    flight: { id, head: gate.head, passed: false, freed: false },
    missed: known?.missed ?? null,
    blind: false,
    refused: false,
    stale: false,
    sweeps: 0,
  };
  return [id, put({ ...gate, flights: id }, key, entry)];
};

const landing = (
  gate: CursorGate,
  key: string,
  flight: number,
  f: (entry: Entry, began: NonNullable<Entry["flight"]>) => Entry,
): CursorGate => {
  const entry = gate.entries[key];
  if (entry === undefined || entry.flight?.id !== flight) return gate;
  return put(gate, key, settled(f({ ...entry, flight: null }, entry.flight)));
};

export const land = (
  gate: CursorGate,
  key: string,
  flight: number,
  snapshot: { readonly cursor: string | null; readonly ids: ReadonlyArray<string> },
): CursorGate => {
  const read = snapshot.cursor === null ? null : position(snapshot.cursor);
  const landed = landing(gate, key, flight, (entry, { head, passed }) => {
    const at = read ?? head;
    return {
      ...entry,
      ids: snapshot.ids,
      landed: at === null ? null : { ...at, flight },
      missed: null,
      blind: at === null,
      stale: passed && (read === null || read.bootEpoch !== gate.boot),
    };
  });
  const ahead =
    landed !== gate && read !== null && (landed.head === null || behind(landed.head, read));
  return ahead ? { ...landed, head: read } : landed;
};

/** A refusal stands until something can change it. Any other failure is for `retry`. */
export const abandon = (
  gate: CursorGate,
  key: string,
  flight: number,
  refused: boolean,
): CursorGate =>
  landing(gate, key, flight, (entry, began) => ({
    ...entry,
    landed: null,
    missed: { flight, count: (entry.missed?.count ?? 0) + 1 },
    refused,
    stale: refused && began.freed,
  }));

export const retry = (gate: CursorGate, key: string, flight: number): CursorGate => {
  const entry = gate.entries[key];
  return entry === undefined || entry.flight !== null || entry.missed?.flight !== flight
    ? gate
    : put(gate, key, { ...entry, stale: true });
};

type Keyed = readonly [key: string, entry: Entry];

const concerned = (gate: CursorGate, { topic, ids }: Change): ReadonlyArray<string> => {
  const entries = Record.toEntries(gate.entries);
  if (topic === "everything") return Arr.map(entries, ([key]) => key);
  const following = Arr.filter(entries, ([, entry]) => entry.topics.includes(topic));
  const names = ([, entry]: Keyed) => entry.ids?.some((id) => ids.includes(id)) === true;
  const named = Arr.filter(following, names);
  if (named.length === 0) {
    return following.flatMap(([key, { exact }]) => (exact === true ? [] : [key]));
  }
  const parted = named.flatMap(([, { shape, group }]) => (shape === "partition" ? [group] : []));
  const mayGain = ([, { shape, group, ids: known }]: Keyed) =>
    known === null || shape === "list" || (shape === "partition" && !parted.includes(group));
  return Arr.map(
    Arr.filter(following, (each) => names(each) || mayGain(each)),
    ([key]) => key,
  );
};

export const advance = (gate: CursorGate, cursor: string, change: Change): CursorGate => {
  const at = position(cursor);
  const reached = at === null ? null : reach(gate, at);
  if (at === null || reached === null) return gate;
  const keys = new Set(concerned(reached, change));
  return mapEntries(reached, (entry, key) => {
    const told = mayFree(entry, change) ? freed(entry) : entry;
    return keys.has(key) ? struck(told, at) : told;
  });
};

export const reopen = (gate: CursorGate, cursor: string): CursorGate => {
  const at = position(cursor);
  const reached = at === null ? null : reach(gate, at);
  if (at === null || reached === null) return gate;
  return mapEntries(reached, (entry) => struck(freed(entry), at));
};

export const release = (gate: CursorGate, keys: ReadonlyArray<string>): CursorGate =>
  mapEntries(gate, (entry, key) =>
    keys.includes(key)
      ? { ...entry, stale: false, blind: false, refused: false, landed: null }
      : entry,
  );

/** effect/ui does not report when it evicts a cache entry, so an old entry is invalidated to find out. */
export const sweep = (gate: CursorGate): CursorGate =>
  withEntries(
    gate,
    Record.map(
      Record.filter(gate.entries, ({ flight, sweeps }) => flight !== null || sweeps < 2),
      (entry) =>
        entry.flight === null
          ? { ...entry, sweeps: entry.sweeps + 1, stale: entry.stale || entry.sweeps === 1 }
          : entry,
    ),
  );

export const oldest = (gate: CursorGate): string | null => {
  const landed = Arr.filter(
    Arr.map(Record.values(gate.entries), (entry) => entry.landed),
    (at) => at !== null,
  );
  if (!Arr.isReadonlyArrayNonEmpty(landed)) return null;
  const { bootEpoch } = Arr.reduce(landed, landed[0], (a, b) => (b.flight < a.flight ? b : a));
  const seqs = landed.filter((at) => at.bootEpoch === bootEpoch).map(({ eventSeq }) => eventSeq);
  return Events.formatCursor(bootEpoch, Math.min(...seqs));
};

/** Queues every read that failed or has no known position, but not those the node refused. */
export const retryUnread = (gate: CursorGate): CursorGate =>
  mapEntries(gate, (entry) =>
    entry.flight === null && !entry.refused && (entry.blind || entry.missed !== null)
      ? { ...entry, stale: true }
      : entry,
  );
