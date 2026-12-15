import type { Schemas } from "../api/client.ts";
import { readVerb, type Reading } from "./verbs.ts";

type Entry = Schemas["HistoryEntry"];
type Action = "restart" | "setup" | "redeploy" | "backup" | "restore" | "export";
export type EventRow = Entry & {
  readonly summary?: Action;
  readonly failure?: Entry;
};

// A manual restart has no operation ID. Allow for the maximum ten-minute stop grace.
const nearby = (older: Entry, newer: Entry) => {
  const ms = Date.parse(newer.at) - Date.parse(older.at);
  return ms >= 0 && ms <= 660_000;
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
  // Attribute the operation to the initiator. The raw view keeps each system event.
  return {
    ...newer,
    actor: older.actor,
    actorName: older.actorName,
    detail: older.detail,
    summary,
  };
};

/** Fold consecutive events for each server, even when other servers interleave or a page ends.
 * Only a redeploy with the very same operation ID may absorb the automatic restart that follows it. */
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

// A start is journalled on admission. Only a separate event proves a failure,
// and a filtered or paginated result cannot establish that the server came up.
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
