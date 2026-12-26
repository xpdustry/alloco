/**
 * The reader of release v2026.12.14, copied as it shipped but for what it exports. The previous image runs it when an
 * update rolls back to it, so what the updater writes must stay readable by it:
 * `git show v2026.12.14:packages/server/src/system/UpdateRecord.ts` and `BootGuard.ts`.
 */
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const FILE = "update.json";
const MAX_BYTES = 1024 * 1024;

const Stage = Schema.Literals([
  "running",
  "rolling_back",
  "awaiting_previous",
  "done",
  "rolled_back",
]);
type Stage = typeof Stage.Type;

const UpdateRecord = Schema.Struct({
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
type UpdateRecord = typeof UpdateRecord.Type;

export const isFinal = (stage: Stage) => stage === "done" || stage === "rolled_back";

type Role = "candidate" | "previous";

/**
 * Builds the ticket stored in `ALLOCO_UPDATE_ID` and the `alloco.update` label so `BootGuard`
 * admits only the container created for the active stage.
 */
const ticketOf = (updateId: string, role: Role) =>
  role === "candidate" ? updateId : `${updateId}.previous`;

const RecordJson = Schema.fromJsonString(UpdateRecord);
const decodeRecord = Schema.decodeUnknownEffect(RecordJson);

class UpdateRecordUnreadable extends Schema.TaggedError<UpdateRecordUnreadable>()(
  "UpdateRecordUnreadable",
  { path: Schema.String, detail: Schema.String },
) {
  override get message() {
    return `${this.path} is unreadable (${this.detail}); repair or remove it by hand before going on.`;
  }
}

export const read = Effect.fn("UpdateRecord.read")(function* (dataDir: string) {
  const host = yield* Host;
  const unreadable = (detail: string) =>
    UpdateRecordUnreadable.make({ path: `${dataDir}/${FILE}`, detail });
  const found = yield* host
    .readFile(dataDir, FILE, { maxBytes: MAX_BYTES })
    .pipe(Effect.mapError((error) => unreadable(error.message)));
  if (Option.isNone(found)) return Option.none<UpdateRecord>();
  const text = new TextDecoder().decode(found.value.content);
  const record = yield* decodeRecord(text).pipe(
    Effect.mapError((error) => unreadable(error.message)),
  );
  return Option.some(record);
});

/**
 * Returns a boot refusal reason when an update is in progress and this container's ticket does not
 * match the active stage (`running` allows only the candidate, `rolling_back` allows none,
 * `awaiting_previous` allows only the previous node). `resume` is the command that finishes it.
 */
export const refusal = (
  record: UpdateRecord | undefined,
  ticket: string | undefined,
  resume = "alloco update resume",
): string | undefined => {
  if (record === undefined || isFinal(record.stage)) return undefined;
  const finish = `Finish it on the host: \`${resume}\``;
  switch (record.stage) {
    case "rolling_back":
      return `update ${record.updateId} is rolling back and restoring the store. ${finish}`;
    case "awaiting_previous":
      return ticket === ticketOf(record.updateId, "previous")
        ? undefined
        : `update ${record.updateId} rolled back and is starting the previous node; this container is not it. ${finish}`;
    case "running":
      return ticket === ticketOf(record.updateId, "candidate")
        ? undefined
        : `update ${record.updateId} to ${record.to.version} is running; this container is not the one it started. ${finish}`;
  }
};
