import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const byKey = Order.mapInput(Order.String, ([key]: readonly [string, unknown]) => key);

const containsRedacted = (value: unknown): boolean => {
  if (Redacted.isRedacted(value)) return true;
  if (Arr.isArray(value)) return Arr.some(value, containsRedacted);
  return Predicate.isReadonlyObject(value) && Arr.some(Record.values(value), containsRedacted);
};

const sorted = (value: unknown): unknown => {
  if (Redacted.isRedacted(value)) return Redacted.value(value);
  if (Arr.isArray(value)) return Arr.map(value, sorted);
  if (!Predicate.isReadonlyObject(value)) return value;
  const entries = Arr.filter(Record.toEntries(value), ([, field]) => field !== undefined);
  return Record.fromEntries(
    Arr.map(Arr.sort(entries, byKey), ([key, field]) => [key, sorted(field)] as const),
  );
};

const spelled = (value: unknown) =>
  encodeJson(sorted(value)).pipe(Effect.catchTags({ SchemaError: Effect.die }));

/**
 * Encodes a JSON value canonically (sorted keys, undefined fields omitted) so equivalent requests
 * hash identically. Dies if `value` contains a `Redacted` leaf; use `encodeSecret` instead.
 */
export const encode = (value: unknown): Effect.Effect<string> =>
  containsRedacted(value)
    ? Effect.die(
        "CanonicalRequest.encode was handed a Redacted value; use CanonicalRequest.encodeSecret",
      )
    : spelled(value);

/** Canonical JSON encoding that unwraps `Redacted` leaves into a `Redacted` output for HMAC verification. */
export const encodeSecret = (value: unknown): Effect.Effect<Redacted.Redacted<string>> =>
  Effect.map(spelled(value), Redacted.make);
