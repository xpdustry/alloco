/**
 * Persists `update.json` outside SQLite so boot can read it before opening the store.
 * Writes atomically via temp file, fsync, rename, and directory fsync.
 */
import * as Machine from "@alloco/core/machines/Machine.ts";
import { BindMount } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as UpdaterMachine from "./UpdaterMachine.ts";

const FILE = "update.json";
export const DATABASE_COPY = "update.alloco.db";
export const SETTINGS_COPY = "update.settings.json";

const MAX_BYTES = 1024 * 1024;

export const LaunchSettings = Schema.Struct({
  name: Schema.NonEmptyString,
  env: Schema.Record(Schema.String, Schema.String),
  mounts: Schema.Array(BindMount),
  /** Has the output of the node's containers. */
  logDir: Schema.NonEmptyString,
  labels: Schema.Record(Schema.String, Schema.String).pipe(Schema.optionalKey),
});
export type LaunchSettings = typeof LaunchSettings.Type;

export const LaunchSettingsJson = Schema.fromJsonString(LaunchSettings);

/**
 * Update lifecycle stages:
 * - `running`: swaps the old node for the candidate; only the candidate may boot.
 * - `rolling_back`: removes the candidate and restores pre-update copies; no node may boot.
 * - `awaiting_previous`: store holds the restored copy; only the recreated previous node may boot.
 * - `done` and `rolled_back`: terminal stages, written only after the active node answers ready.
 */
export const Stage = Schema.Literals([
  "running",
  "rolling_back",
  "awaiting_previous",
  "done",
  "rolled_back",
]);
export type Stage = typeof Stage.Type;

/** An update as everyone but the updater sees it, and as releases before the machine stored it. */
export const UpdateRecord = Schema.Struct({
  ...UpdaterMachine.about,
  stage: Stage,
  /** SHA-256 digests of the copies from before the update. */
  backup: Schema.NullOr(Schema.Struct({ database: Schema.String, settings: Schema.String })),
  failure: Schema.NullOr(Schema.String),
  /** Seconds a node has to answer ready, when the run that started the update set it. */
  deadlineSeconds: Schema.Int.pipe(Schema.optionalKey),
  startedAt: Schema.Int,
  updatedAt: Schema.Int,
});
export type UpdateRecord = typeof UpdateRecord.Type;

export const isFinal = (stage: Stage) => stage === "done" || stage === "rolled_back";

export type Role = "candidate" | "previous";

/**
 * Builds the ticket stored in `ALLOCO_UPDATE_ID` and the `alloco.update` label so `BootGuard`
 * admits only the container created for the active stage.
 */
export const ticketOf = (updateId: string, role: Role) =>
  role === "candidate" ? updateId : `${updateId}.previous`;

/** The machine's record as `update.json` keeps it. Every release can read `release`: who wrote it. */
export const Stored = Schema.Struct({
  release: Schema.String,
  updatedAt: Schema.Int,
  revision: Schema.Int,
  write: Schema.NonEmptyString,
  holder: Schema.Int,
  owner: Schema.String,
  moves: Schema.Int,
  state: Schema.Unknown,
});
const Json = Schema.fromJsonString(
  Schema.Struct({
    release: Schema.String.pipe(Schema.optionalKey),
    state: Schema.Unknown.pipe(Schema.optionalKey),
  }),
);
const decodeHead = Schema.decodeUnknownEffect(Json);
const decodeStored = Schema.decodeUnknownEffect(Schema.fromJsonString(Stored));
const decodeBefore = Schema.decodeUnknownEffect(Schema.fromJsonString(UpdateRecord));

/**
 * `text` as the record it is: of the machine, or of the release before it, whose updater put the
 * first release with the machine on the node. That one can go in the release after.
 */
export const decode = Effect.fnUntraced(function* (text: string) {
  const { release: by, state } = yield* decodeHead(text);
  if (state === undefined) {
    return { _tag: "Before", record: yield* decodeBefore(text) } as const;
  }
  // First: a later release may keep the rest of the file in another shape too.
  const decoded = yield* Effect.mapError(Machine.decode(UpdaterMachine.Updater, state), (error) =>
    error._tag === "MachineOtherFormat" && by !== undefined
      ? NewerRecord.make({ release: by })
      : error,
  );
  const { release, updatedAt, ...stored } = yield* decodeStored(text);
  return { _tag: "Machine", release, updatedAt, stored, state: decoded } as const;
});

/** An update as it is shown, from the state of its machine. */
const shown = (state: Machine.State<typeof UpdaterMachine.Updater>, updatedAt: number) => {
  const { updateId, from, to, imageId, settingsFile, deadlineSeconds, startedAt } = state;
  const record: UpdateRecord = {
    updateId,
    ...(state.kind === undefined ? {} : { kind: state.kind }),
    stage: UpdaterMachine.stageOf(state),
    from,
    to,
    imageId,
    settingsFile,
    backup: "backup" in state ? state.backup : null,
    failure: "failure" in state ? state.failure : null,
    deadlineSeconds,
    startedAt,
    updatedAt,
  };
  return record;
};

export const { DISK_ADVICE } = UpdaterMachine;

/** The machine's record has a format of a later release. */
class NewerRecord extends Schema.TaggedError<NewerRecord>()("NewerRecord", {
  release: Schema.String,
}) {
  override get message() {
    return `This update belongs to alloco ${this.release}. This alloco is older and cannot read its record, so nothing changed. Use alloco ${this.release} on the host.\n\n  alloco update resume`;
  }
}

class UpdateRecordUnreadable extends Schema.TaggedError<UpdateRecordUnreadable>()(
  "UpdateRecordUnreadable",
  {
    path: Schema.String,
    detail: Schema.String,
    /** The disk did not give the file, which may be whole. */
    isDiskError: Schema.Boolean,
    /** A later release wrote the file, which is whole. `detail` says what to do. */
    isNewer: Schema.Boolean.pipe(Schema.optionalKey),
  },
) {
  override get message() {
    if (this.isNewer === true) return this.detail;
    if (this.isDiskError) return `${this.path} cannot be read (${this.detail}). ${DISK_ADVICE}`;
    return `${this.path} is unreadable (${this.detail}); repair or remove it by hand before going on.`;
  }
}

export const read = Effect.fn("UpdateRecord.read")(function* (dataDir: string) {
  const host = yield* Host;
  const unreadable = (detail: string, isDiskError = false) =>
    UpdateRecordUnreadable.make({ path: `${dataDir}/${FILE}`, detail, isDiskError });
  const found = yield* host
    .readFile(dataDir, FILE, { maxBytes: MAX_BYTES })
    .pipe(
      Effect.mapError((error) =>
        unreadable(
          error.message,
          error._tag === "HostFsError" && !/\b(?:EACCES|EPERM)\b/u.test(error.detail),
        ),
      ),
    );
  if (Option.isNone(found)) return Option.none<UpdateRecord>();
  const text = new TextDecoder().decode(found.value.content);
  const file = yield* decode(text).pipe(
    Effect.mapError((error) =>
      error._tag === "NewerRecord"
        ? UpdateRecordUnreadable.make({
            path: `${dataDir}/${FILE}`,
            detail: error.message,
            isDiskError: false,
            isNewer: true,
          })
        : unreadable(error.message),
    ),
  );
  return Option.some(file._tag === "Before" ? file.record : shown(file.state, file.updatedAt));
});

/**
 * Whether nothing can roll the store back any more. Anyone can read `done` before it is on disk,
 * and a power cut then brings the unfinished record back. A second fsync does not tell: Linux
 * reports a failed one once, and the next succeeds with the rename still lost. The updater removes
 * its copy of the database only after its own fsync succeeded, so a copy that is gone does tell.
 * `rolled_back` may fall back to `awaiting_previous`, which restores nothing.
 */
export const isSettled = Effect.fn("UpdateRecord.isSettled")(function* (
  dataDir: string,
  { stage, backup }: UpdateRecord,
) {
  if (stage !== "done" || backup === null) return isFinal(stage);
  const host = yield* Host;
  return yield* host.statPath(dataDir, DATABASE_COPY).pipe(
    Effect.map(Option.isNone),
    Effect.catch((error) =>
      Effect.as(Effect.logWarning(`cannot tell whether ${DATABASE_COPY} is gone`, error), false),
    ),
  );
});

/** Returns true when an update is not settled or `update.json` is unreadable (matching `BootGuard`). */
export const unsettled = (dataDir: string) =>
  read(dataDir).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (record) => Effect.map(isSettled(dataDir, record), (settled) => !settled),
      }),
    ),
    Effect.catchTags({
      UpdateRecordUnreadable: (error) =>
        Effect.as(Effect.logWarning("update record unreadable", error.message), true),
    }),
  );
