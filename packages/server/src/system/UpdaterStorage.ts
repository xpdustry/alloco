/**
 * Keeps the updater's record in `update.json`, outside SQLite, so boot can read it before it
 * opens the store. The file holds what every release reads there, and the machine's record
 * beside it under `machine`: one file, replaced whole. A write is a new file that is synced and
 * renamed, then a receipt that names that write. Only the writer makes the receipt, after its own
 * sync succeeded: a record without its receipt is visible, and may not survive a power cut.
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

import * as UpdateRecord from "./UpdateRecord.ts";
import { stageOf, Updater } from "./UpdaterMachine.ts";

/** The record of the update: its files are `update.json`, `update.receipt` and `update.lock`. */
export const ID = "update";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
/** What `UpdateRecord.read` takes, in every release. A longer file would not be read again. */
const MAX_BYTES = 1024 * 1024;

const Stored = Schema.Struct({
  revision: Schema.Int,
  write: Schema.NonEmptyString,
  holder: Schema.Int,
  owner: Schema.String,
  moves: Schema.Int,
  state: Schema.Unknown,
});
const File = Schema.fromJsonString(
  Schema.Struct({
    ...UpdateRecord.UpdateRecord.fields,
    stage: UpdateRecord.StageOnDisk,
    machine: Stored.pipe(Schema.optionalKey),
  }),
);
const decodeFile = Schema.decodeUnknownEffect(File);
const encodeFile = Schema.encodeEffect(File);

class UpdateRecordRefused extends Schema.TaggedError<UpdateRecordRefused>()("UpdateRecordRefused", {
  path: Schema.String,
  /** `legacy`: an update of a release without the machine has not ended. `large`: too long. */
  why: Schema.Literals(["legacy", "large"]),
  detail: Schema.String,
}) {
  override get message() {
    return this.why === "legacy"
      ? `${this.path} holds ${this.detail}, which a release before this one started and has not finished. Finish it with that release: \`alloco update resume\`.`
      : `The update record would be ${this.detail} long, and ${this.path} is read up to ${MAX_BYTES} bytes. Nothing was written.`;
  }
}

/**
 * A settled update of a release before the machine, as the machine that ended there: the update
 * that ran under its ID is still the answer to that ID. Its write is named after the record, so
 * the next update replaces this one and no other. That release did not record the times it gave
 * the update. A state that has ended does not use them.
 */
const ended = (legacy: UpdateRecord.UpdateRecord): Driver.Stored => {
  const { stage, backup, failure, updatedAt, deadlineSeconds, ...update } = legacy;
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
        ? { _tag: "Done", ...update, ...times, backup }
        : { _tag: "RolledBack", ...update, ...times, backup, failure: failure ?? "" },
  };
};

/** Another writer holds the lock for the time of one write: a few tries outlast it. */
const waiting = {
  schedule: Schedule.spaced("20 millis"),
  times: 100,
  while: (error: { readonly _tag: string }) => error._tag === "LockHeld",
};

export const make = Effect.fnUntraced(function* (dir: string) {
  const host = yield* Host;
  const path = `${dir}/${ID}.json`;

  const text = Effect.fnUntraced(function* (file: string) {
    const found = yield* host.readFile(dir, file, { maxBytes: MAX_BYTES });
    return Option.map(found, ({ content }) => new TextDecoder().decode(content));
  });

  /**
   * The file as it is, and the machine's record in it. A file without one is of a release before
   * the machine: its update has ended once it is settled, until then it is not ours.
   */
  const stored = Effect.fnUntraced(function* () {
    const found = yield* text(`${ID}.json`);
    if (Option.isNone(found)) return undefined;
    const { machine, ...onDisk } = yield* decodeFile(found.value);
    const legacy = { ...onDisk, stage: UpdateRecord.stageOnDisk(onDisk.stage) };
    if (machine !== undefined) return { content: found.value, machine };
    const settled = yield* Effect.provideService(UpdateRecord.isSettled(dir, legacy), Host, host);
    if (settled) return { content: found.value, machine: ended(legacy) };
    return yield* UpdateRecordRefused.make({
      path,
      why: "legacy",
      detail: `update ${legacy.updateId} to ${legacy.to.version}`,
    });
  });

  /** What every release reads, from the state of the machine. */
  const encoded = Effect.fnUntraced(function* (machine: Driver.Stored) {
    const state = yield* Machine.decode(Updater, machine.state);
    const { updateId, from, to, imageId, settingsFile, deadlineSeconds, startedAt } = state;
    const content = yield* encodeFile({
      updateId,
      ...(state.kind === undefined ? {} : { kind: state.kind }),
      stage: state._tag === "Accepted" ? "accepted" : stageOf(state),
      from,
      to,
      imageId,
      settingsFile,
      backup: "backup" in state ? state.backup : null,
      failure: "failure" in state ? state.failure : null,
      deadlineSeconds,
      startedAt,
      updatedAt: yield* Clock.currentTimeMillis,
      machine,
    });
    const bytes = new TextEncoder().encode(`${content}\n`);
    if (bytes.length <= MAX_BYTES) return bytes;
    return yield* UpdateRecordRefused.make({
      path,
      why: "large",
      detail: `${bytes.length} bytes`,
    });
  });

  /** Under the lock: writes what `next` gives when the record is still the write `expected`. */
  const replace = Effect.fn("UpdaterStorage.replace")(function* (
    expected: string | null,
    write: string,
    next: (
      content: string | undefined,
    ) => Effect.Effect<Uint8Array, Schema.SchemaError | UpdateRecordRefused>,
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

  return {
    read,
    apply: ({ expected, next }: Driver.Proposal) =>
      replace(expected, next.write, () => encoded(next)),
    // The same bytes again: nothing of the record changes, its time of writing neither.
    confirm: (_: string, record: Driver.Stored) =>
      replace(record.write, record.write, (content) =>
        content === undefined ? encoded(record) : Effect.succeed(new TextEncoder().encode(content)),
      ),
  } satisfies Driver.Storage<unknown>;
});
