import { type Access, Errors } from "@alloco/contract";
import type * as ConsoleErrors from "@alloco/runtime/console/ConsoleErrors.ts";
import type * as EngineErrors from "@alloco/runtime/engine/EngineErrors.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import type { SqlError } from "effect/sql";

import type * as AccessErrors from "#access/AccessErrors.ts";
import type * as BackupStoreErrors from "#backups/store/BackupStoreErrors.ts";
import type * as OpsErrors from "#ops/OperationErrors.ts";
import { overCap, problemOf } from "#storage/files/FileProblems.ts";
import type * as StorageErrors from "#storage/StorageErrors.ts";
import type * as StoreErrors from "#store/StoreErrors.ts";
import type * as SystemErrors from "#system/SystemErrors.ts";
import type * as UnitErrors from "#units/UnitErrors.ts";

type Problem =
  | Errors.Unauthenticated
  | Errors.Forbidden
  | Errors.NotFound
  | Errors.Conflict
  | Errors.Busy
  | Errors.ValidationProblem;

const conflict = (code: Errors.ConflictCode, detail: string) =>
  Errors.Conflict.make({ code, detail });
const invalid = (code: Errors.ValidationCode, detail: string, pointer?: string) =>
  Errors.ValidationProblem.make(
    pointer === undefined ? { code, detail } : { code, detail, pointer },
  );

const forbidden = (
  detail: string,
  missing: ReadonlyArray<Access.MissingRight>,
  extendUrl: string | undefined,
) =>
  Errors.Forbidden.make(
    extendUrl === undefined ? { detail, missing } : { detail, missing, extendUrl },
  );

/** Nothing the caller did or can mend: the request dies, and the log says why. */
type Fault =
  | ConsoleErrors.ConsoleRingError
  | StorageErrors.HostFsError
  | StorageErrors.SymlinkRefused
  | StorageErrors.QuotaError
  | EngineErrors.EngineError
  | EngineErrors.EngineBadRequest
  | EngineErrors.EngineNotFound
  | EngineErrors.EngineConflict
  | StoreErrors.StoreError
  | StoreErrors.StoreFull
  | StoreErrors.FailpointTriggered
  | StoreErrors.SecretDecryptError
  | StoreErrors.SecretNotFound
  | SqlError.SqlError;

const unauthenticated = (
  _error:
    | AccessErrors.Unauthenticated
    | AccessErrors.InvalidCredentials
    | AccessErrors.InvalidBootstrapToken,
) => Errors.Unauthenticated.make({});
const throttled = (refused: SystemErrors.LoginThrottled | SystemErrors.PairingsFull) =>
  Errors.TooManyRequests.make({ retryAfterSeconds: refused.retryAfterSeconds });

const notFound = (id: string) => Errors.NotFound.make({ id });

type Outage =
  | Errors.EngineOffline
  | Errors.Unavailable
  | Errors.TooManyRequests
  | Errors.PayloadTooLarge;

const filesProblem = (
  refusal:
    | StorageErrors.FilesNotFound
    | StorageErrors.FilesExist
    | StorageErrors.FilesOverDiskLimit
    | StorageErrors.FilesPathRefused
    | StorageErrors.FilesHelperFailed,
) => problemOf(refusal);

const handlers = {
  NotFound: (missing: StoreErrors.NotFound) => notFound(missing.resource),
  Conflict: (clash: StoreErrors.Conflict) => conflict(clash.code, clash.detail),
  Invalid: (bad: StoreErrors.Invalid) => invalid(bad.code, bad.detail, bad.pointer),
  Unauthenticated: unauthenticated,
  InvalidCredentials: unauthenticated,
  InvalidBootstrapToken: unauthenticated,
  Forbidden: (refused: AccessErrors.Forbidden) =>
    forbidden(refused.reason, refused.missing, refused.extendUrl),
  GrantCeilingExceeded: (refused: AccessErrors.GrantCeilingExceeded) =>
    forbidden(
      "You can only grant permissions you have on this resource.",
      refused.missing,
      refused.extendUrl,
    ),
  InviteInvalid: (_error: AccessErrors.InviteInvalid) => notFound("invite"),
  PairingInvalid: (_error: SystemErrors.PairingInvalid) => notFound("pairing"),
  PairingsFull: throttled,
  BootstrapAlreadyCompleted: (_error: AccessErrors.BootstrapAlreadyCompleted) =>
    conflict("bootstrap_completed", "This node is already set up."),
  LoginThrottled: throttled,
  SystemBackupFailed: (failed: SystemErrors.SystemBackupFailed) =>
    Errors.Unavailable.make({ service: "backup_store", detail: failed.detail }),
  UpdaterUnavailable: (failed: SystemErrors.UpdaterUnavailable) =>
    Errors.Unavailable.make({ service: "updater", detail: failed.detail }),
  FilesNotFound: filesProblem,
  FilesExist: filesProblem,
  VolumeHasBackups: (kept: StorageErrors.VolumeHasBackups) =>
    Errors.Conflict.make({
      code: "volume_has_backups",
      detail: kept.message,
      backups: kept.backups,
    }),
  VolumeBudgetExceeded: (over: StorageErrors.VolumeBudgetExceeded) =>
    Errors.Conflict.make({
      code: "budget_exceeded",
      detail: over.message,
      capacity: [
        {
          resource: "disk",
          requested: over.requestedBytes,
          available: over.availableBytes,
          limit: over.budgetBytes,
        },
      ],
    }),
  BudgetExceeded: (over: OpsErrors.BudgetExceeded) =>
    Errors.Conflict.make({
      code: "budget_exceeded",
      detail: over.message,
      capacity: [
        {
          resource: over.resource,
          requested: over.requested,
          available: over.available,
          limit: over.budget,
        },
      ],
    }),
  DiskLimitExceeded: (over: UnitErrors.DiskLimitExceeded) =>
    Errors.Conflict.make({
      code: "disk_limit_exceeded",
      detail: over.message,
      capacity: Arr.flatMap(over.volumes, (volume) => {
        const { volumeId, name, bytesUsed, capBytes, inodesUsed, inodesCap } = volume;
        const disk = overCap(volumeId, bytesUsed, capBytes, 0, "disk", name);
        if (inodesUsed <= inodesCap) return [disk];
        const inodes = overCap(volumeId, inodesUsed, inodesCap, 0, "inodes", name);
        return bytesUsed > capBytes ? [disk, inodes] : [inodes];
      }),
    }),
  OperationNotRecoverable: (settledAlready: OpsErrors.OperationNotRecoverable) =>
    conflict(
      "operation_not_recoverable",
      `This operation is ${settledAlready.state}. Recovery is only available when it needs attention.`,
    ),
  ConsoleNotAttached: (_error: ConsoleErrors.ConsoleNotAttached) =>
    conflict(
      "console_not_attached",
      "The console is disconnected. Start the server or wait for it to reconnect.",
    ),
  ConsoleCommandTooLong: (error: ConsoleErrors.ConsoleCommandTooLong) =>
    conflict("console_command_too_long", error.message),
  ConsoleWriteFailed: (_error: ConsoleErrors.ConsoleWriteFailed) =>
    conflict("console_write_failed", "The console did not accept the command."),
  FilesOverDiskLimit: filesProblem,
  OperationBusy: (busy: OpsErrors.OperationBusy) =>
    Errors.Busy.make({
      locks: busy.locks,
      ...(busy.operations === undefined ? {} : { operations: busy.operations }),
    }),
  TemplateError: (bad: StorageErrors.TemplateError) => invalid("template_error", bad.detail),
  KeyPatchError: (bad: StorageErrors.KeyPatchError) => invalid("key_patch_error", bad.message),
  FilesPathRefused: filesProblem,
  FilesHelperFailed: filesProblem,
  EngineOffline: (error: EngineErrors.EngineOffline) =>
    error.containerId === undefined
      ? Errors.EngineOffline.make({})
      : Errors.Unavailable.make({ service: "container", detail: error.message }),
  EngineRecovering: (recovering: UnitErrors.EngineRecovering) =>
    Errors.Unavailable.make({ service: "engine", detail: recovering.message }),
  BackupStoreError: (_error: BackupStoreErrors.BackupStoreError) =>
    Errors.Unavailable.make({ service: "backup_store" }),
  BackupDestinationInvalid: (bad: BackupStoreErrors.BackupDestinationInvalid) =>
    conflict("backup_destination_invalid", bad.detail),
  UploadTooLarge: (big: BackupStoreErrors.UploadTooLarge) =>
    Errors.PayloadTooLarge.make({ detail: big.detail, limitBytes: big.limitBytes }),
  StoreBusy: (_error: StoreErrors.StoreBusy) => Errors.Busy.make({ locks: ["store"] }),
};

type Mapped = {
  [K in keyof typeof handlers]: Parameters<(typeof handlers)[K]>[0];
}[keyof typeof handlers];

export type Known = Mapped | Fault;

export type ProblemOf<E extends Known> =
  Extract<E, Mapped> extends infer M extends Mapped
    ? ReturnType<(typeof handlers)[M["_tag"]]>
    : never;

const isMapped = (error: Known): error is Mapped => Object.hasOwn(handlers, error._tag);

function translate<E extends Known>(error: E): Effect.Effect<never, ProblemOf<E>>;
function translate(error: Known): Effect.Effect<never, Problem | Outage> {
  if (!isMapped(error)) return Effect.die(error);
  const problem = Match.valueTags(error, handlers);
  return problem._tag === "Unavailable"
    ? Effect.andThen(
        Effect.logWarning(`${problem.service} unavailable`, error),
        Effect.fail(problem),
      )
    : Effect.fail(problem);
}

export const problems = <A, E extends Known, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catch(effect, (error) => translate(error));

export const concealed =
  (id: string) =>
  <A, P extends { readonly _tag: string }, R>(
    effect: Effect.Effect<A, P, R>,
  ): Effect.Effect<A, P | Errors.NotFound, R> =>
    Effect.mapError(effect, (problem) =>
      problem._tag === "NotFound" ? Errors.NotFound.make({ id }) : problem,
    );
