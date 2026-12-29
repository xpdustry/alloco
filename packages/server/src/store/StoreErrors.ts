import { Errors } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { SqlError } from "effect/sql";

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  resource: Schema.String,
}) {}

export class Conflict extends Schema.TaggedError<Conflict>()("Conflict", {
  code: Errors.ConflictCode,
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export class Invalid extends Schema.TaggedError<Invalid>()("Invalid", {
  code: Errors.ValidationCode,
  detail: Schema.String,
  /** JSON Pointer to the refused request field, when one is at fault. */
  pointer: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    return this.detail;
  }
}

/** `cause` and what caused it, outermost first: SQLite's own error lies several levels down. */
const causesOf = (cause: unknown) => {
  const chain = [cause];
  for (let depth = 0; depth < 8; depth++) {
    const last = chain.at(-1);
    if (!Predicate.hasProperty(last, "cause")) break;
    chain.push(last.cause);
  }
  return chain;
};

export const innermostMessage = (cause: unknown): string | undefined =>
  causesOf(cause)
    .map((each) => (Predicate.hasProperty(each, "message") ? each.message : each))
    .findLast((message): message is string => typeof message === "string" && message !== "");

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `${this.operation} failed: ${innermostMessage(this.cause) ?? "no reason given"}`;
  }
}

const SQLITE_IOERR = 10;
const SQLITE_FULL = 13;
const SQLITE_CANTOPEN = 14;

export const primaryResultCode = (cause: unknown): number | undefined =>
  Predicate.hasProperty(cause, "errno") && typeof cause.errno === "number"
    ? cause.errno & 0xff
    : undefined;

/** Whether the disk below the database failed, rather than the query. */
export const isDiskFailure = ({ cause }: StoreError) =>
  causesOf(cause)
    .map(primaryResultCode)
    .some((code) => code === SQLITE_IOERR || code === SQLITE_CANTOPEN);

const PreflightProblemCode = Schema.Literals([
  "data-directory-mode",
  "data-directory-owner",
  "database-mode",
  "database-owner",
  "database-not-sqlite",
  "database-corrupt",
  "database-unreadable",
  "database-not-alloco",
  "schema-newer",
  "schema-older",
  "swap-unfinished",
  "key-missing",
  "key-mode",
  "key-owner",
  "key-mismatch",
  "key-orphaned",
]);

const PreflightProblem = Schema.Struct({
  code: PreflightProblemCode,
  what: Schema.String,
  fix: Schema.String,
});
export type PreflightProblem = typeof PreflightProblem.Type;

export class StoreUnusable extends Schema.TaggedError<StoreUnusable>()("StoreUnusable", {
  dataDir: Schema.String,
  problems: Schema.Array(PreflightProblem),
}) {
  override get message() {
    return [
      `alloco cannot use the database in ${this.dataDir}:`,
      ...this.problems.map((problem) => `- ${problem.what}\n  fix: ${problem.fix}`),
      "Run `alloco recover doctor` to check the backups, the disk and the last update too.",
    ].join("\n");
  }
}

export class StoreBusy extends Schema.TaggedError<StoreBusy>()("StoreBusy", {
  operation: Schema.String,
}) {}

export class StoreFull extends Schema.TaggedError<StoreFull>()("StoreFull", {
  operation: Schema.String,
}) {}

export class KeyRingCorrupt extends Schema.TaggedError<KeyRingCorrupt>()("KeyRingCorrupt", {
  path: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.path}: ${this.detail}`;
  }
}

export class SecretDecryptError extends Schema.TaggedError<SecretDecryptError>()(
  "SecretDecryptError",
  { table: Schema.String, rowId: Schema.String },
) {}

export class SecretNotFound extends Schema.TaggedError<SecretNotFound>()("SecretNotFound", {
  secretVersionId: Schema.String,
}) {}

export class FailpointTriggered extends Schema.TaggedError<FailpointTriggered>()(
  "FailpointTriggered",
  { point: Schema.String },
) {}

export type StoreFailure = StoreError | StoreBusy | StoreFull;

export const toStoreFailure = (operation: string, error: SqlError.SqlError): StoreFailure => {
  if (error.reason._tag === "LockTimeoutError") return StoreBusy.make({ operation });
  return primaryResultCode(error.reason.cause) === SQLITE_FULL
    ? StoreFull.make({ operation })
    : StoreError.make({ operation, cause: error });
};

export type WithoutSqlError<E> = Exclude<E, Extract<E, SqlError.SqlError>>;

const isSqlErrorOf = <E>(error: E): error is Extract<E, SqlError.SqlError> =>
  SqlError.isSqlError(error);

/** Turns SQLite's errors into `StoreFailure` and leaves the rest of `E` as they are. */
export const refineSqlError =
  (operation: string) =>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, WithoutSqlError<E> | StoreFailure, R> =>
    Effect.catchIf<A, E, R, Extract<E, SqlError.SqlError>, never, StoreFailure, never>(
      effect,
      isSqlErrorOf,
      (error) => Effect.fail(toStoreFailure(operation, error)),
    );

/** For the errors a transaction adds around a body `refineSqlError` already went over. */
export const mapSqlError =
  (operation: string) =>
  <E>(error: E | SqlError.SqlError): E | StoreFailure =>
    SqlError.isSqlError(error) ? toStoreFailure(operation, error) : error;
