/**
 * Maps domain failures to RFC 9457 problems.
 * Internal store and host faults become defects so the router returns a bare 500 without leaking
 * internal details in response bodies.
 */
import { type Access, Errors, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type * as AccessErrors from "#access/Errors.ts";
import type * as ConsoleErrors from "#console/Errors.ts";
import type * as LifecycleErrors from "#lifecycle/Errors.ts";
import type * as OpsErrors from "#ops/Errors.ts";
import type * as StorageErrors from "#storage/Errors.ts";
import type * as StoreErrors from "#store/Errors.ts";
import type * as SystemErrors from "#system/Errors.ts";

export type Known =
  | StoreErrors.NotFound
  | StoreErrors.Conflict
  | StoreErrors.Invalid
  | AccessErrors.Unauthenticated
  | AccessErrors.Forbidden
  | AccessErrors.ApprovalRejected
  | AccessErrors.GrantCeilingExceeded
  | AccessErrors.InvalidCredentials
  | AccessErrors.BootstrapAlreadyCompleted
  | AccessErrors.InvalidBootstrapToken
  | AccessErrors.InviteInvalid
  | AccessErrors.TokenCannotDecideRequest
  | ConsoleErrors.ConsoleNotAttached
  | ConsoleErrors.ConsoleWriteFailed
  | ConsoleErrors.ConsoleRingError
  | StorageErrors.VolumeBudgetExceeded
  | StorageErrors.VolumeHasBackups
  | StorageErrors.TemplateError
  | StorageErrors.KeyPatchError
  | StorageErrors.HostFsError
  | StorageErrors.SymlinkRefused
  | StorageErrors.QuotaError
  | StorageErrors.FilesPathRefused
  | StorageErrors.FilesNotFound
  | StorageErrors.FilesExist
  | StorageErrors.FilesOverDiskLimit
  | StorageErrors.FilesHelperFailed
  | StorageErrors.UploadRejected
  | OpsErrors.OperationBusy
  | OpsErrors.OperationNotRecoverable
  | OpsErrors.BudgetExceeded
  | LifecycleErrors.DiskLimitExceeded
  | LifecycleErrors.EngineOffline
  | LifecycleErrors.RootlessEngine
  | LifecycleErrors.EngineError
  | LifecycleErrors.EngineBadRequest
  | LifecycleErrors.EngineNotFound
  | LifecycleErrors.EngineConflict
  | LifecycleErrors.BackupStoreError
  | LifecycleErrors.BackupDestinationInvalid
  | SystemErrors.LoginThrottled
  | SystemErrors.SystemBackupFailed
  | SystemErrors.UpdaterUnavailable
  | StoreErrors.StoreError
  | StoreErrors.StoreBusy
  | StoreErrors.StoreFull
  | StoreErrors.FailpointTriggered
  | StoreErrors.SecretDecryptError
  | StoreErrors.SecretNotFound
  | SqlError.SqlError;

export type Problem =
  | Errors.Unauthenticated
  | Errors.Forbidden
  | Errors.ApprovalRejected
  | Errors.NotFound
  | Errors.Conflict
  | Errors.Busy
  | Errors.ValidationProblem;

const conflict = (
  code: Errors.ConflictCode,
  detail: string,
  capacity?: ReadonlyArray<Errors.Capacity>,
) => Errors.Conflict.make(capacity === undefined ? { code, detail } : { code, detail, capacity });
const invalid = (code: Errors.ValidationCode, detail: string) =>
  Errors.ValidationProblem.make({ code, detail });

const isVolumeId = Schema.is(Ids.VolumeId);

const overCap = (
  volumeId: string,
  holding: number,
  cap: number,
  incoming = 0,
  resource: "disk" | "inodes" = "disk",
): Errors.Capacity => ({
  resource,
  ...(isVolumeId(volumeId) ? { volumeId } : {}),
  requested: holding + incoming,
  available: Math.max(0, cap - holding),
  limit: cap,
});
const forbidden = (detail: string, missing: ReadonlyArray<Access.MissingRight>) =>
  Errors.Forbidden.make({ detail, missing });

const defect = () => undefined;
const unauthenticated = () => Errors.Unauthenticated.make({});

const engineOffline = () => Errors.EngineOffline.make({});
const notFound = (id: string) => Errors.NotFound.make({ id });

/** Outage problems declared only on specific endpoints; anywhere else they become defects. */
type Outage = Errors.EngineOffline | Errors.Unavailable | Errors.TooManyRequests;

const OUTAGES: ReadonlySet<string> = new Set<Outage["_tag"]>([
  "EngineOffline",
  "Unavailable",
  "TooManyRequests",
]);
const isOutage = (problem: Problem | Outage): problem is Outage => OUTAGES.has(problem._tag);

const problemOf = (error: Known): Problem | Outage | undefined =>
  Match.valueTags(error, {
    NotFound: (missing) => notFound(missing.resource),
    Conflict: (clash) => conflict(clash.code, clash.detail),
    Invalid: (bad) => invalid(bad.code, bad.detail),
    Unauthenticated: unauthenticated,
    InvalidCredentials: unauthenticated,
    InvalidBootstrapToken: unauthenticated,
    Forbidden: (refused) => forbidden(refused.reason, refused.missing),
    GrantCeilingExceeded: (refused) =>
      forbidden("You can only grant permissions you have on this resource.", refused.missing),
    TokenCannotDecideRequest: () =>
      forbidden("Sign in as a person to approve or reject this request.", [{ kind: "person" }]),
    ApprovalRejected: (rejected) => Errors.ApprovalRejected.make({ requestId: rejected.requestId }),
    InviteInvalid: () => notFound("invite"),
    BootstrapAlreadyCompleted: () =>
      conflict("bootstrap_completed", "This node is already set up."),
    LoginThrottled: (throttled) =>
      Errors.TooManyRequests.make({ retryAfterSeconds: throttled.retryAfterSeconds }),
    SystemBackupFailed: (failed) =>
      Errors.Unavailable.make({ service: "backup_store", detail: failed.detail }),
    UpdaterUnavailable: (failed) =>
      Errors.Unavailable.make({ service: "updater", detail: failed.detail }),
    FilesNotFound: (missing) => notFound(missing.path),
    FilesExist: (there) =>
      Errors.Conflict.make({
        code: "already_exists",
        detail: there.message,
        entries: there.entries,
      }),
    VolumeHasBackups: (kept) =>
      Errors.Conflict.make({
        code: "volume_has_backups",
        detail: kept.message,
        backups: kept.backups,
      }),
    VolumeBudgetExceeded: (over) =>
      conflict("budget_exceeded", over.message, [
        {
          resource: "disk",
          requested: over.requestedBytes,
          available: over.availableBytes,
          limit: over.budgetBytes,
        },
      ]),
    BudgetExceeded: (over) =>
      conflict("budget_exceeded", over.message, [
        {
          resource: over.resource,
          requested: over.requested,
          available: over.available,
          limit: over.budget,
        },
      ]),
    DiskLimitExceeded: (over) =>
      conflict(
        "disk_limit_exceeded",
        over.message,
        Arr.flatMap(over.volumes, (volume) => {
          const items: Array<Errors.Capacity> = [];
          if (volume.bytesUsed > volume.capBytes) {
            items.push(overCap(volume.volumeId, volume.bytesUsed, volume.capBytes, 0, "disk"));
          }
          if (volume.inodesUsed > volume.inodesCap) {
            items.push(overCap(volume.volumeId, volume.inodesUsed, volume.inodesCap, 0, "inodes"));
          }
          return items.length > 0
            ? items
            : [overCap(volume.volumeId, volume.bytesUsed, volume.capBytes, 0, "disk")];
        }),
      ),
    OperationNotRecoverable: (settledAlready) =>
      conflict(
        "operation_not_recoverable",
        `This operation is ${settledAlready.state}. Recovery is only available when it needs attention.`,
      ),
    ConsoleNotAttached: () =>
      conflict(
        "console_not_attached",
        "The console is disconnected. Start the server or wait for it to reconnect.",
      ),
    ConsoleWriteFailed: () =>
      conflict("console_write_failed", "The console did not accept the command."),
    FilesOverDiskLimit: (over) =>
      conflict("disk_limit_exceeded", over.message, [
        over.resource === "inodes"
          ? overCap(
              over.volumeId,
              over.inodesUsed ?? 0,
              over.inodesCap ?? 0,
              over.incomingInodes ?? 0,
              "inodes",
            )
          : overCap(over.volumeId, over.bytesUsed, over.capBytes, over.incomingBytes, "disk"),
      ]),
    UploadRejected: (refused) => conflict("upload_rejected", refused.reason),
    OperationBusy: (busy) =>
      Errors.Busy.make({
        locks: busy.locks,
        ...(busy.operations === undefined ? {} : { operations: busy.operations }),
      }),
    TemplateError: (bad) => invalid("template_error", bad.detail),
    KeyPatchError: (bad) => invalid("key_patch_error", bad.message),
    FilesPathRefused: (bad) => invalid("path_refused", `${bad.path}: ${bad.reason}`),
    FilesHelperFailed: (failed) => invalid("files_command_failed", failed.detail),
    EngineOffline: engineOffline,
    RootlessEngine: engineOffline,
    BackupStoreError: () => Errors.Unavailable.make({ service: "backup_store" }),
    BackupDestinationInvalid: (bad) => conflict("backup_destination_invalid", bad.detail),
    ConsoleRingError: defect,
    HostFsError: defect,
    SymlinkRefused: defect,
    QuotaError: defect,
    EngineError: defect,
    EngineBadRequest: defect,
    EngineNotFound: defect,
    EngineConflict: defect,
    StoreBusy: () => Errors.Busy.make({ locks: ["store"] }),
    StoreError: defect,
    StoreFull: defect,
    FailpointTriggered: defect,
    SecretDecryptError: defect,
    SecretNotFound: defect,
    SqlError: defect,
  });

const failAllowing = <O extends Outage["_tag"]>(...declared: ReadonlyArray<O>) => {
  const isDeclared = (outage: Outage): outage is Extract<Outage, { readonly _tag: O }> =>
    Arr.some(declared, (tag) => tag === outage._tag);
  return (error: Known): Effect.Effect<never, Problem | Extract<Outage, { readonly _tag: O }>> => {
    const problem = problemOf(error);
    if (problem === undefined) return Effect.die(error);
    if (!isOutage(problem)) return Effect.fail(problem);
    if (!isDeclared(problem)) return Effect.die(error);
    // Log the full upstream failure before returning the redacted 503 problem.
    const logged: Outage = problem;
    return Effect.andThen(
      logged._tag === "Unavailable"
        ? Effect.logWarning(`${logged.service} unavailable`, error)
        : Effect.void,
      Effect.fail(problem),
    );
  };
};

const failWith = failAllowing<never>();

const failWithEngine = failAllowing("EngineOffline");

const failWithUpstream = failAllowing("Unavailable");

export const problems = <A, E extends Known, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, Problem, R> => Effect.catch(effect, (error: Known) => failWith(error));

export const problemsUpstream = <A, E extends Known, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, Problem | Errors.Unavailable, R> =>
  Effect.catch(effect, (error: Known) => failWithUpstream(error));

const failWithThrottle = failAllowing("TooManyRequests");

export const problemsThrottled = <A, E extends Known, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, Problem | Errors.TooManyRequests, R> =>
  Effect.catch(effect, (error: Known) => failWithThrottle(error));

const pending = (requestId: Ids.RequestId): Errors.ApprovalPending => ({
  status: "approval_required",
  requestId,
});

const settleWith =
  <P>(fail: (error: Known) => Effect.Effect<never, P>) =>
  <R, E extends Known, Q>(
    call: Effect.Effect<R, E | AccessErrors.ApprovalRequired, Q>,
  ): Effect.Effect<R | Errors.ApprovalPending, P, Q> =>
    Effect.catch(
      call,
      (error: Known | AccessErrors.ApprovalRequired): Effect.Effect<Errors.ApprovalPending, P> =>
        error._tag === "ApprovalRequired" ? Effect.succeed(pending(error.requestId)) : fail(error),
    );

export const settled = settleWith(failWith);

export const settledOnEngine = settleWith(failWithEngine);

export const settledUpstream = settleWith(failWithUpstream);

/**
 * Rewrites any `NotFound` problem to reference `id` so hidden resources look identical to
 * nonexistent ones without leaking parent or related resource IDs.
 */
export const concealed =
  (id: string) =>
  <A, P extends { readonly _tag: string }, R>(
    effect: Effect.Effect<A, P, R>,
  ): Effect.Effect<A, P | Errors.NotFound, R> =>
    Effect.mapError(effect, (problem) =>
      problem._tag === "NotFound" ? Errors.NotFound.make({ id }) : problem,
    );
