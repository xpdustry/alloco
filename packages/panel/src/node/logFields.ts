import type { Schemas } from "../api/client.ts";

type Entry = Schemas["SystemLogEntry"];

/** Ids that tell lines apart least at a glance: phones keep them for the drawer. */
export const TRAILING = new Set(["requestId", "fiberId"]);

/** An annotation's value as the log wrote it: text as is, anything else as JSON. */
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

const orderedAnnotations = (entry: Entry): ReadonlyArray<readonly [string, string]> =>
  Object.entries(entry.annotations ?? {})
    .toSorted(([a], [b]) => Number(TRAILING.has(a)) - Number(TRAILING.has(b)))
    .map(([key, value]) => [key, shown(value)] as const);

/** The line's own fields, which the rest of the entry does not already say. */
const OWN_FIELDS = new Set(["message", "level", "timestamp", "annotations", "cause"]);

const isEmpty = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === "" ||
  (typeof value === "object" && Object.keys(value).length === 0);

/**
 * What the raw line holds beyond its message and annotations, such as trace and span ids, spans
 * and the fiber: everything a correlation needs, without repeating the rest.
 */
export const contextOf = (raw: string): ReadonlyArray<readonly [string, string]> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  return Object.entries(parsed)
    .filter(([key, value]) => !OWN_FIELDS.has(key) && !isEmpty(value))
    .map(([key, value]) => [key, shown(value)] as const);
};

/** Annotations with a value, and the names of those without one. */
export const splitAnnotations = (entry: Entry) => {
  const all = orderedAnnotations(entry);
  const unset = Object.entries(entry.annotations ?? {})
    .filter(([, value]) => value === null)
    .map(([key]) => key);
  return { set: all.filter(([key]) => !unset.includes(key)), unset };
};
