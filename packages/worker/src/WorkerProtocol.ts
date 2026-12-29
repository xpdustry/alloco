/** What a worker prints on stderr for the node to read. */
import * as Schema from "effect/Schema";

export const RESULT_PREFIX = "alloco-result ";
/** Before `{"done":n,"total":n}`, in bytes read: printed at most once for each percent. */
export const PROGRESS_PREFIX = "alloco-progress ";
export const EXIT_FAILED = 1;
export const EXIT_REFUSED = 2;
export const EXIT_DISK_FULL = 3;

/** What the entries counted so far take on the volume. */
const Footprint = Schema.Struct({ bytes: Schema.Int, inodes: Schema.Int });
export type Footprint = typeof Footprint.Type;

const OkResult = Schema.Struct({
  status: Schema.Literal("ok"),
  snapshotted: Schema.optional(Schema.Boolean),
  seeded: Schema.optional(Schema.Boolean),
  user: Schema.optional(Schema.Struct({ uid: Schema.Int, gid: Schema.Int })),
});
export type OkPayload = Omit<typeof OkResult.Type, "status">;

const RefusalKind = {
  missing: Schema.optional(Schema.Boolean),
  exists: Schema.optional(Schema.Boolean),
  /** How many entries are in the way. */
  entries: Schema.optional(Schema.Int),
};
export type RefusalKind = Schema.Struct.Type<typeof RefusalKind>;

const Failure = {
  detail: Schema.optional(Schema.String),
  /** Whether a restore had changed the volume. */
  mutated: Schema.optional(Schema.Boolean),
};

export const WorkerResult = Schema.Union([
  OkResult,
  Schema.Struct({ status: Schema.Literal("refused"), ...Failure, ...RefusalKind }),
  Schema.Struct({
    status: Schema.Literal("disk_full"),
    ...Failure,
    footprint: Schema.optional(Footprint),
  }),
  Schema.Struct({ status: Schema.Literal("failed"), ...Failure }),
  Schema.Struct({ status: Schema.Literal("stopped") }),
]);
export type WorkerResult = typeof WorkerResult.Type;
