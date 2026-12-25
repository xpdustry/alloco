import type { History } from "@alloco/contract";
import * as DateTime from "effect/DateTime";

import { pluralOf, readVerb, times, type Plural, type Reading } from "./historyWording.ts";

type Entry = History.HistoryEntry;
const ms = (at: DateTime.Utc) => DateTime.toEpochMillis(at);
type Action = "restart" | "setup" | "redeploy" | "backup" | "restore" | "export";
export type EventRow = Entry & {
  readonly summary?: Action;
  readonly failure?: Entry;
};

/** A manual restart has no operation ID, and a stop may take ten minutes. */
const FOLD_MS = 660_000;

const nearby = (older: Entry, newer: Entry) => {
  const apart = ms(newer.at) - ms(older.at);
  return apart >= 0 && apart <= FOLD_MS;
};

const resumedAfter = (reason: unknown) => {
  switch (reason) {
    case "Stopped for a backup.":
      return "backup";
    case "Stopped for a restore.":
      return "restore";
    case "Stopped for an export.":
      return "export";
    default:
      return undefined;
  }
};

const requested = (previous: EventRow, start: Entry): Action | undefined => {
  if (
    previous.verb === "unit.stop" &&
    previous.detail["reason"] === "Restarting." &&
    previous.actor === start.actor &&
    nearby(previous, start)
  )
    return "restart";
  if (start.actor !== "system" || start.operationId === null) return undefined;
  if (previous.verb === "unit.created") return "setup";
  if (previous.verb === "unit.redeploy") return "redeploy";
  if (previous.verb === "unit.stop") return resumedAfter(previous.detail["reason"]);
  return undefined;
};

const mergeOlder = (older: Entry, newer: EventRow): EventRow | undefined => {
  if (
    newer.verb === "unit.stopped.diskLimit" &&
    older.verb === "unit.stop" &&
    older.detail["reason"] === "Stopped by alloco: over its disk limit." &&
    nearby(older, newer)
  )
    return newer;
  if (newer.verb === "unit.start.failed" && older.verb === "unit.start" && nearby(older, newer)) {
    return { ...older, failure: newer };
  }
  if (newer.verb !== "unit.start") return undefined;
  if (
    newer.summary !== undefined &&
    !(newer.summary === "restart" && older.verb === "unit.redeploy")
  )
    return undefined;
  const summary = requested(older, newer);
  if (summary === undefined) return undefined;
  return {
    ...newer,
    actor: older.actor,
    actorName: older.actorName,
    detail: older.detail,
    summary,
  };
};

export const summarize = (entries: ReadonlyArray<Entry>): ReadonlyArray<EventRow> => {
  const rows: Array<EventRow> = [];
  const preceding = new Map<string, number>();
  for (const entry of entries) {
    if (entry.unitId === null) {
      rows.push(entry);
      continue;
    }
    const latest = preceding.get(entry.unitId);
    if (latest !== undefined) {
      const newer = rows[latest];
      if (newer !== undefined && newer.operationId === entry.operationId) {
        const merged = mergeOlder(entry, newer);
        if (merged !== undefined) {
          rows[latest] = merged;
          continue;
        }
      }
    }
    preceding.set(entry.unitId, rows.length);
    rows.push(entry);
  }
  return rows;
};

export interface Group {
  readonly kind: "group";
  readonly entries: readonly [EventRow, ...ReadonlyArray<EventRow>];
  readonly more: boolean;
}
export type Item = EventRow | Group;

export const isGroup = (item: Item): item is Group => "kind" in item;

const GAP_MS = 5 * 60_000;

const SUMMARY_PLURALS: Readonly<Record<Action, Plural | null>> = {
  restart: times(() => ({
    before: "Requested restart of",
    beforeLocal: "Requested restart",
    after: "",
  })),
  setup: null,
  redeploy: null,
  backup: null,
  restore: null,
  export: null,
};

const groupPlural = (row: EventRow) => {
  if (row.failure !== undefined) return null;
  return row.summary === undefined ? pluralOf(row.verb) : SUMMARY_PLURALS[row.summary];
};

const repeatable = (row: EventRow) => {
  const plural = groupPlural(row);
  if (plural === null || row.operationId !== null) return false;
  return row.actor.startsWith("token:") || plural.stretch !== undefined;
};

const gapOf = (row: EventRow) => groupPlural(row)?.stretch?.gapMs ?? GAP_MS;

const targetOf = (row: Entry) => row.unitId ?? row.projectId ?? row.organisationId ?? "node";

const sameness = (row: EventRow) => {
  const varies = new Set(groupPlural(row)?.varies);
  const detail = Object.keys(row.detail)
    .filter((key) => !varies.has(key))
    .toSorted()
    .map((key) => [key, row.detail[key]]);
  const place = [row.unitId, row.projectId, row.organisationId];
  return [row.actor, row.summary ?? row.verb, ...place, ...detail.flat()].map(String).join("\n");
};

export const collapse = (
  rows: ReadonlyArray<EventRow>,
  edge: DateTime.Utc | null,
): ReadonlyArray<Item> => {
  interface Run {
    readonly action: string;
    readonly target: string;
    readonly entries: [EventRow, ...Array<EventRow>];
    oldest: EventRow;
  }
  const items: Array<EventRow | Run> = [];
  const runs = new Map<string, Run>();
  const last = new Map<string, string>();
  const oldest = new Map<string, EventRow>();
  const prior = new Map<string, string | undefined>();
  for (const row of rows) {
    const target = targetOf(row);
    prior.set(target, last.get(target));
    oldest.set(target, row);
    if (!repeatable(row)) {
      items.push(row);
      last.set(target, row.id);
      continue;
    }
    const action = sameness(row);
    const run = runs.get(action);
    const gap = run === undefined ? -1 : ms(run.oldest.at) - ms(row.at);
    if (run !== undefined && last.get(target) === action && gap >= 0 && gap <= gapOf(row)) {
      run.entries.push(row);
      run.oldest = row;
    } else {
      const fresh: Run = { action, target, entries: [row], oldest: row };
      runs.set(action, fresh);
      items.push(fresh);
    }
    last.set(target, action);
  }
  const unsettled = (row: EventRow | undefined): row is EventRow =>
    edge !== null &&
    row?.verb === "unit.start" &&
    row.summary === undefined &&
    ms(row.at) - ms(edge) <= FOLD_MS;
  const near = (run: Run, at: DateTime.Utc) => ms(run.oldest.at) - ms(at) <= gapOf(run.oldest);
  const continues = (run: Run) => {
    if (edge === null || runs.get(run.action) !== run) return false;
    if (last.get(run.target) === run.action) return near(run, edge);
    const start = oldest.get(run.target);
    const [newest] = run.entries;
    return (
      unsettled(start) &&
      newest.summary === "restart" &&
      start.actor === newest.actor &&
      prior.get(run.target) === run.action &&
      near(run, start.at)
    );
  };
  return items.map((item) => {
    if (!("action" in item)) return item;
    if (item.entries.length === 1) return item.entries[0];
    return { kind: "group", entries: item.entries, more: continues(item) };
  });
};

export const groupReading = (group: Group): Reading => {
  const [newest] = group.entries;
  const reading = readingOf(newest);
  const plural = groupPlural(newest);
  if (plural === null) return reading;
  const count = `${group.entries.length}${group.more ? "+" : ""}`;
  return {
    glyph: reading.glyph,
    tone: reading.tone,
    note: null,
    ...plural.wording(count, newest.detail),
  };
};

export const readingOf = (entry: EventRow): Reading => {
  if (entry.failure !== undefined) {
    const reading = readVerb(entry.failure.verb, entry.failure.detail);
    if (entry.summary === "setup")
      return {
        ...reading,
        before: "Created",
        beforeLocal: "Created,",
        after: "but startup failed",
      };
    if (entry.summary === "redeploy") return { ...reading, after: "after redeploy" };
    if (entry.summary === "restart") return { ...reading, before: "Failed to restart" };
    return reading;
  }
  if (entry.summary === undefined) return readVerb(entry.verb, entry.detail);
  switch (entry.summary) {
    case "restart":
      return {
        before: "Requested restart of",
        beforeLocal: "Requested restart",
        after: "",
        glyph: "restart",
        tone: "cycle",
        note: null,
      };
    case "setup":
      return {
        before: "Created",
        after: "with auto-start",
        glyph: "create",
        tone: "up",
        note: null,
      };
    case "redeploy":
      return readVerb("unit.redeploy", entry.detail);
    case "backup":
    case "restore":
    case "export":
      return { ...readVerb("unit.start", entry.detail), after: `after ${entry.summary}` };
  }
};

/** For a short list: a stretch of console commands counts once, so it cannot push the rest out. */
export const digest = (entries: ReadonlyArray<Entry>): ReadonlyArray<EventRow> =>
  collapse(summarize(entries), null).flatMap((item) => {
    if (!isGroup(item)) return [item];
    return groupPlural(item.entries[0])?.stretch === undefined ? item.entries : [item.entries[0]];
  });
