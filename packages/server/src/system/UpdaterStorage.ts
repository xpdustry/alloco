/**
 * Keeps a machine's record in a file outside SQLite, so boot can read it before it opens the
 * store. A write is a new file that is synced and renamed over the record, then a receipt that
 * names that write. Only the writer makes the receipt, after its own sync succeeded: a record
 * without its receipt is visible, and may not survive a power cut.
 */
import { FileMode } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import type * as Driver from "@alloco/core/machines/Driver.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const MAX_BYTES = 1024 * 1024;

const Record = Schema.fromJsonString(
  Schema.Struct({
    revision: Schema.Int,
    write: Schema.NonEmptyString,
    holder: Schema.Int,
    owner: Schema.String,
    moves: Schema.Int,
    state: Schema.Unknown,
  }),
);
const decodeRecord = Schema.decodeUnknownEffect(Record);
const encodeRecord = Schema.encodeEffect(Record);

/** Another writer holds the lock for the time of one write: a few tries outlast it. */
const waiting = {
  schedule: Schedule.spaced("20 millis"),
  times: 100,
  while: (error: { readonly _tag: string }) => error._tag === "LockHeld",
};

/** The records of `dir`, each in `<id>.json` with `<id>.receipt` and `<id>.lock` beside it. */
export const make = Effect.fnUntraced(function* (dir: string) {
  const host = yield* Host;

  const text = Effect.fnUntraced(function* (file: string) {
    const found = yield* host.readFile(dir, file, { maxBytes: MAX_BYTES });
    return Option.map(found, ({ content }) => new TextDecoder().decode(content));
  });

  const stored = Effect.fnUntraced(function* (id: string) {
    const found = yield* text(`${id}.json`);
    if (Option.isNone(found)) return Option.none<Driver.Stored>();
    const record: Driver.Stored = yield* decodeRecord(found.value);
    return Option.some(record);
  });

  const put = Effect.fnUntraced(function* (id: string, record: Driver.Stored) {
    const encoded = yield* encodeRecord(record);
    const bytes = (content: string) => new TextEncoder().encode(content);
    // Each call is a new file, synced, renamed, and its directory synced.
    yield* host.writeFileAt(dir, `${id}.json`, bytes(`${encoded}\n`), { mode: PRIVATE_FILE });
    yield* host.writeFileAt(dir, `${id}.receipt`, bytes(record.write), { mode: PRIVATE_FILE });
  });

  /** Writes `next` when the record is still the write `expected`, under the lock of the record. */
  const replace = Effect.fn("UpdaterStorage.replace")(function* (
    id: string,
    expected: string | null,
    next: Driver.Stored,
  ) {
    yield* Bounded.retry(host.acquireStoreLock(`${dir}/${id}.lock`), waiting);
    const now = yield* stored(id);
    if ((Option.getOrUndefined(now)?.write ?? null) !== expected) return false;
    yield* put(id, next);
    return true;
  }, Effect.scoped);

  const read = Effect.fnUntraced(function* (id: string) {
    const record = yield* stored(id);
    if (Option.isNone(record)) return Option.none<Driver.Found>();
    const receipt = yield* text(`${id}.receipt`);
    const durable = Option.getOrUndefined(receipt) === record.value.write;
    return Option.some({ ...record.value, durable });
  });

  return {
    read,
    apply: ({ id, expected, next }: Driver.Proposal) => replace(id, expected, next),
    confirm: (id: string, record: Driver.Stored) => replace(id, record.write, record),
  } satisfies Driver.Storage<unknown>;
});
