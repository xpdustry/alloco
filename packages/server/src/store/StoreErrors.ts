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

// SQLite's actual error message sits several levels down the cause chain.
export const innermostMessage = (cause: unknown): string | undefined => {
  let current = cause;
  let found: string | undefined = typeof cause === "string" && cause !== "" ? cause : undefined;
  for (let depth = 0; depth < 8 && Predicate.isObject(current); depth++) {
    if (Predicate.hasProperty(current, "message") && Predicate.isString(current.message)) {
      if (current.message !== "") found = current.message;
    }
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return found;
};

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `${this.operation} failed: ${innermostMessage(this.cause) ?? "no reason given"}`;
  }
}

const SQLITE_IOERR = 10;
const SQLITE_CANTOPEN = 14;

/** Whether the disk below the database failed, rather than the query. */
export const isDiskFailure = ({ cause }: StoreError) => {
  let current: unknown = cause;
  for (let depth = 0; depth < 8 && Predicate.isObject(current); depth++) {
    const code = primaryResultCode(current);
    if (code === SQLITE_IOERR || code === SQLITE_CANTOPEN) return true;
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return false;
};

const PreflightProblemCode = Schema.Literals([
  "data-directory-mode",
  "data-directory-owner",
  "database-mode",
  "database-owner",
  "database-not-sqlite",
  "database-torn",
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
  "key-staged-unsafe",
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
      "Run `alloco recover doctor` for the whole picture.",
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

const SQLITE_FULL = 13;

export const primaryResultCode = (cause: unknown): number | undefined =>
  Predicate.hasProperty(cause, "errno") && typeof cause.errno === "number"
    ? cause.errno & 0xff
    : undefined;

export const toStoreFailure = (operation: string, error: SqlError.SqlError): StoreFailure => {
  if (error.reason._tag === "LockTimeoutError") {
    return StoreBusy.make({ operation });
  }
  if (primaryResultCode(error.reason.cause) === SQLITE_FULL) {
    return StoreFull.make({ operation });
  }
  return StoreError.make({ operation, cause: error });
};

export const fromSqlError = (operation: string) => (error: SqlError.SqlError) =>
  toStoreFailure(operation, error);

export type WithoutSqlError<E> = Exclude<E, Extract<E, SqlError.SqlError>>;

const isSqlErrorOf = <E>(error: E): error is Extract<E, SqlError.SqlError> =>
  SqlError.isSqlError(error);

export const refineSqlError =
  (operation: string) =>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, WithoutSqlError<E> | StoreFailure, R> =>
    effect.pipe(
      Effect.catchIf<E, Extract<E, SqlError.SqlError>, never, StoreFailure, never>(
        isSqlErrorOf,
        (error) => Effect.fail(toStoreFailure(operation, error)),
      ),
    );

export const mapSqlError =
  (operation: string) =>
  <E>(error: E | SqlError.SqlError): E | StoreFailure =>
    SqlError.isSqlError(error) ? toStoreFailure(operation, error) : error;
