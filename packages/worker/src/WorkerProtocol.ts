import * as Schema from "effect/Schema";

export const RESULT_PREFIX = "alloco-result ";
/** Before `{"done":n,"total":n}`, in bytes read: printed at most once for each percent. */
export const PROGRESS_PREFIX = "alloco-progress ";
export const EXIT_FAILED = 1;
export const EXIT_REFUSED = 2;
export const EXIT_DISK_FULL = 3;

/** Env var carrying the 32-byte hex HMAC key for authenticating Files merge journals. */
export const JOURNAL_KEY_ENV = "ALLOCO_JOURNAL_KEY";

export const Footprint = Schema.Struct({
  entries: Schema.Int,
  bytes: Schema.Int,
  inodes: Schema.Int,
  contents: Schema.Int,
});
export type Footprint = typeof Footprint.Type;

const Skipped = Schema.Struct({ sockets: Schema.Int, devices: Schema.Int });

const ResolvedUser = Schema.Struct({ uid: Schema.Int, gid: Schema.Int });

const OkResult = Schema.Struct({
  status: Schema.Literal("ok"),
  footprint: Schema.optional(Footprint),
  skipped: Schema.optional(Skipped),
  snapshotted: Schema.optional(Schema.Boolean),
  seeded: Schema.optional(Schema.Boolean),
  bytes: Schema.optional(Schema.Int),
  user: Schema.optional(ResolvedUser),
});
type OkResult = typeof OkResult.Type;

export type OkPayload = Omit<OkResult, "status">;

const RefusedResult = Schema.Struct({
  status: Schema.Literal("refused"),
  detail: Schema.optional(Schema.String),
  mutated: Schema.optional(Schema.Boolean),
  missing: Schema.optional(Schema.Boolean),
  exists: Schema.optional(Schema.Boolean),
  entries: Schema.optional(Schema.Int),
});

const DiskFullResult = Schema.Struct({
  status: Schema.Literal("disk_full"),
  detail: Schema.optional(Schema.String),
  mutated: Schema.optional(Schema.Boolean),
  footprint: Schema.optional(Footprint),
});

const FailedResult = Schema.Struct({
  status: Schema.Literal("failed"),
  detail: Schema.optional(Schema.String),
  mutated: Schema.optional(Schema.Boolean),
});

const StoppedResult = Schema.Struct({
  status: Schema.Literal("stopped"),
});

export const WorkerResult = Schema.Union([
  OkResult,
  RefusedResult,
  DiskFullResult,
  FailedResult,
  StoppedResult,
]);
export type WorkerResult = typeof WorkerResult.Type;

export type FailureResult = Exclude<WorkerResult, OkResult>;
