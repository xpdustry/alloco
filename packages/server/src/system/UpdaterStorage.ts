/**
 * Keeps the updater's record in `update.json`, outside SQLite, so boot can read it before it
 * opens the store. A write is a new file that is synced and renamed, then a receipt that names
 * that write. Only the writer makes the receipt, after its own sync succeeded: a record without
 * its receipt is visible, and may not survive a power cut.
 */
import { FileMode } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import type * as Driver from "@alloco/core/machines/Driver.ts";
import * as Machine from "@alloco/core/machines/Machine.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as InstallSettings from "./InstallSettings.ts";
import * as UpdateRecord from "./UpdateRecord.ts";
import { Updater } from "./UpdaterMachine.ts";

/** The record of the update: its files are `update.json`, `update.receipt` and `update.lock`. */
export const ID = "update";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
/** What `UpdateRecord.read` takes, in every release. A longer file would not be read again. */
const MAX_BYTES = 1024 * 1024;

const encodeFile = Schema.encodeEffect(Schema.fromJsonString(UpdateRecord.Stored));

class UpdateRecordRefused extends Schema.TaggedError<UpdateRecordRefused>()("UpdateRecordRefused", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/**
 * A settled update of the release before the machine, as the machine that ended there: its ID is
 * still answered with it. Its write is named after the record, so the next update replaces this
 * one and no other. A state that has ended does not use the times that release did not record.
 */
const ended = (legacy: UpdateRecord.UpdateRecord): Driver.Stored => {
  const { stage, failure, updatedAt, deadlineSeconds, ...update } = legacy;
  const backup = legacy.backup ?? { database: "", settings: "" };
  const times = {
    deadlineSeconds: deadlineSeconds ?? 0,
    settleSeconds: 0,
    copySeconds: 0,
    engineSeconds: 0,
  };
  return {
    revision: 0,
    write: `${stage}.${update.updateId}.${updatedAt}`,
    holder: 0,
    owner: "",
    moves: 0,
    state:
      stage === "done"
        ? { format: Updater.version, _tag: "Done", ...update, ...times, backup }
        : {
            format: Updater.version,
            _tag: "RolledBack",
            ...update,
            ...times,
            backup: legacy.backup,
            failure: failure ?? "",
          },
  };
};

/** Another writer holds the lock for the time of one write: a few tries outlast it. */
const waiting = {
  schedule: Schedule.spaced("20 millis"),
  times: 100,
  while: (error: { readonly _tag: string }) => error._tag === "LockHeld",
};

/** `release` is the one that writes: the alloco that runs the update. */
export const make = Effect.fnUntraced(function* (dir: string, release: string) {
  const host = yield* Host;
  const path = `${dir}/${ID}.json`;

  const text = Effect.fnUntraced(function* (file: string) {
    const found = yield* host.readFile(dir, file, { maxBytes: MAX_BYTES });
    return Option.map(found, ({ content }) => new TextDecoder().decode(content));
  });

  /** The file as it is, and the machine's record in it. */
  const stored = Effect.fnUntraced(function* () {
    const found = yield* text(`${ID}.json`);
    if (Option.isNone(found)) return undefined;
    const content = found.value;
    const file = yield* UpdateRecord.decode(content);
    if (file._tag === "Machine") return { content, release: file.release, machine: file.stored };
    const { record } = file;
    const settled = yield* Effect.provideService(UpdateRecord.isSettled(dir, record), Host, host);
    if (settled) return { content, release: undefined, machine: ended(record) };
    const before = `${InstallSettings.binDirOf(dir)}/alloco.before-update`;
    return yield* UpdateRecordRefused.make({
      detail: `The update to ${record.to.version} is not finished. The alloco from before it has to finish it. Run on the host:\n\n  chmod +x ${before} && ${before} update resume --data-dir ${dir}`,
    });
  });

  const encoded = Effect.fnUntraced(function* (machine: Driver.Stored) {
    yield* Machine.decode(Updater, machine.state);
    const updatedAt = yield* Clock.currentTimeMillis;
    const content = yield* encodeFile({ release, updatedAt, ...machine });
    const bytes = new TextEncoder().encode(`${content}\n`);
    if (bytes.length <= MAX_BYTES) return bytes;
    return yield* UpdateRecordRefused.make({
      detail: `The update record would be ${bytes.length} bytes long, and ${path} is read up to ${MAX_BYTES} bytes. Nothing was written.`,
    });
  });

  /** Under the lock: writes what `next` gives when the record is still the write `expected`. */
  const replace = Effect.fn("UpdaterStorage.replace")(function* (
    expected: string | null,
    write: string,
    next: (
      content: string | undefined,
    ) => Effect.Effect<Uint8Array, Schema.SchemaError | Machine.OtherFormat | UpdateRecordRefused>,
  ) {
    yield* Bounded.retry(host.acquireStoreLock(`${dir}/${ID}.lock`), waiting);
    const now = yield* stored();
    if ((now?.machine.write ?? null) !== expected) return false;
    const bytes = yield* next(now?.content);
    // Each call is a new file, synced, renamed, and its directory synced.
    yield* host.writeFileAt(dir, `${ID}.json`, bytes, { mode: PRIVATE_FILE });
    yield* host.writeFileAt(dir, `${ID}.receipt`, new TextEncoder().encode(write), {
      mode: PRIVATE_FILE,
    });
    return true;
  }, Effect.scoped);

  const read = Effect.fnUntraced(function* () {
    const now = yield* stored();
    if (now === undefined) return Option.none<Driver.Found>();
    const receipt = yield* text(`${ID}.receipt`);
    const durable = Option.getOrUndefined(receipt) === now.machine.write;
    return Option.some({ ...now.machine, durable });
  });

  const storage = {
    read,
    apply: ({ expected, next }: Driver.Proposal) =>
      replace(expected, next.write, () => encoded(next)),
    // The same bytes again: nothing of the record changes, its time of writing neither.
    confirm: (_: string, record: Driver.Stored) =>
      replace(record.write, record.write, (content) =>
        content === undefined ? encoded(record) : Effect.succeed(new TextEncoder().encode(content)),
      ),
  } satisfies Driver.Storage<unknown>;
  /** `writer`: the release that wrote the record, when that has the machine. */
  return { ...storage, read, writer: Effect.map(stored(), (now) => now?.release) };
});
