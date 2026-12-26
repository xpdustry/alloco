/**
 * Persists `update.json` outside SQLite so boot can read it before opening the store.
 * Writes atomically via temp file, fsync, rename, and directory fsync.
 */
import { FileMode } from "@alloco/contract";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { BindMount, ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const FILE = "update.json";
export const DATABASE_COPY = "update.alloco.db";
export const SETTINGS_COPY = "update.settings.json";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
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

/**
 * The stage as `update.json` has it. `accepted` is `running` to everyone who reads the record here.
 * v2026.12.14 cannot read it and stops: it would roll a version back whose changes were taken.
 */
export const StageOnDisk = Schema.Literals([...Stage.literals, "accepted"]);
export const stageOnDisk = (stage: typeof StageOnDisk.Type): Stage =>
  stage === "accepted" ? "running" : stage;

export const UpdateRecord = Schema.Struct({
  updateId: Schema.NonEmptyString,
  /** `restart` recreates the node with the image it ran, so settings that apply on restart do. */
  kind: Schema.Literals(["update", "restart"]).pipe(Schema.optionalKey),
  stage: Stage,
  from: Schema.Struct({
    containerId: ContainerId,
    name: Schema.String,
    image: Schema.String,
    imageId: ImageId,
    digest: Schema.NullOr(Schema.String),
  }),
  to: Schema.Struct({
    image: Schema.NonEmptyString,
    version: Schema.NonEmptyString,
    digest: Schema.NonEmptyString,
    /** The release's gateway and builder images, set in the candidate's `launch.json`. */
    gatewayImage: Schema.NonEmptyString.pipe(Schema.optionalKey),
    builderImage: Schema.NonEmptyString.pipe(Schema.optionalKey),
  }),
  imageId: ImageId,
  settingsFile: Schema.NonEmptyString,
  /**
   * SHA-256 digests of the pre-update copies, which rollback verifies before restoring. `binary` is
   * the host's `alloco`, absent when the update does not replace it.
   */
  backup: Schema.NullOr(
    Schema.Struct({
      database: Schema.String,
      settings: Schema.String,
      binary: Schema.String.pipe(Schema.optionalKey),
    }),
  ),
  failure: Schema.NullOr(Schema.String),
  /** Seconds a node has to answer ready, when the run that started the update set it. */
  deadlineSeconds: Schema.Int.pipe(Schema.optionalKey),
  startedAt: Schema.Int,
  updatedAt: Schema.Int,
});
export type UpdateRecord = typeof UpdateRecord.Type;

export const isFinal = (stage: Stage) => stage === "done" || stage === "rolled_back";

/** Whether `target` is what `record` puts on the node: the same release, in the same way. */
export const sameTarget = (
  record: Pick<UpdateRecord, "kind" | "to">,
  target: {
    readonly image: string;
    readonly version: string;
    readonly digest: string;
    readonly gatewayImage?: string | undefined;
    readonly builderImage?: string | undefined;
    readonly restart?: boolean | undefined;
  },
) =>
  (record.kind === "restart") === (target.restart === true) &&
  record.to.image === target.image &&
  record.to.version === target.version &&
  record.to.digest === target.digest &&
  record.to.gatewayImage === target.gatewayImage &&
  record.to.builderImage === target.builderImage;

export type Role = "candidate" | "previous";

/**
 * Builds the ticket stored in `ALLOCO_UPDATE_ID` and the `alloco.update` label so `BootGuard`
 * admits only the container created for the active stage.
 */
export const ticketOf = (updateId: string, role: Role) =>
  role === "candidate" ? updateId : `${updateId}.previous`;

const RecordJson = Schema.fromJsonString(UpdateRecord);
const RecordOnDisk = Schema.fromJsonString(
  Schema.Struct({ ...UpdateRecord.fields, stage: StageOnDisk }),
);
const decodeOnDisk = Schema.decodeEffect(RecordOnDisk);
const decodeRecord = (text: string) =>
  Effect.map(decodeOnDisk(text), (record): UpdateRecord => ({
    ...record,
    stage: stageOnDisk(record.stage),
  }));
const encodeRecord = Schema.encodeEffect(RecordJson);

/** Once a filesystem has seen a disk error, only mounting it again brings it back. */
export const DISK_ADVICE =
  "Check the data disk and reboot the host. Then run `alloco update resume`.";

class UpdateRecordUnreadable extends Schema.TaggedError<UpdateRecordUnreadable>()(
  "UpdateRecordUnreadable",
  {
    path: Schema.String,
    detail: Schema.String,
    /** The disk did not give the file, which may be whole. */
    isDiskError: Schema.Boolean,
  },
) {
  override get message() {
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
  const record = yield* decodeRecord(text).pipe(
    Effect.mapError((error) => unreadable(error.message)),
  );
  return Option.some(record);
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

export const write = Effect.fn("UpdateRecord.write")(function* (
  dataDir: string,
  record: UpdateRecord,
) {
  const host = yield* Host;
  const text = yield* Effect.orDie(encodeRecord(record));
  yield* host.writeFileAt(dataDir, FILE, new TextEncoder().encode(`${text}\n`), {
    mode: PRIVATE_FILE,
  });
});
