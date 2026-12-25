import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";

const byKey = Order.mapInput(Order.String, ([key]: readonly [string, unknown]) => key);

const sortKeys = (_key: string, field: unknown): unknown =>
  Predicate.isReadonlyObject(field) && !Arr.isArray(field)
    ? Record.fromEntries(Arr.sort(Record.toEntries(field), byKey))
    : field;

/** Deterministic JSON serialization with sorted object keys. */
export const canonicalJson = (value: unknown): string =>
  // oxlint-disable-next-line effecttsgo/global-json -- plain acyclic data built here; stringify cannot throw on it.
  JSON.stringify(value, sortKeys);
