import { type Access, Errors } from "@alloco/contract";
import type * as ConsoleErrors from "@alloco/runtime/console/ConsoleErrors.ts";
import type * as EngineErrors from "@alloco/runtime/engine/EngineErrors.ts";
import { NOT_THE_VOLUME } from "@alloco/runtime/host/VolumeRoots.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import type { SqlError } from "effect/sql";

import type * as AccessErrors from "#access/AccessErrors.ts";
import type * as BackupErrors from "#backups/BackupErrors.ts";
import type * as BackupStoreErrors from "#backups/store/BackupStoreErrors.ts";
import type * as OpsErrors from "#ops/OperationErrors.ts";
import { overCap, problemOf as filesProblem } from "#storage/files/FileProblems.ts";
import type * as StorageErrors from "#storage/StorageErrors.ts";
import type * as StoreErrors from "#store/StoreErrors.ts";
import type * as SystemErrors from "#system/SystemErrors.ts";
import type * as UnitErrors from "#units/UnitErrors.ts";

export type Known =
  | StoreErrors.NotFound
  | StoreErrors.Conflict
  | StoreErrors.Invalid
  | AccessErrors.Unauthenticated
  | AccessErrors.Forbidden
  | AccessErrors.GrantCeilingExceeded
  | AccessErrors.InvalidCredentials
  | AccessErrors.BootstrapAlreadyCompleted
  | AccessErrors.InvalidBootstrapToken
  | AccessErrors.InviteInvalid
  | ConsoleErrors.ConsoleNotAttached
  | ConsoleErrors.ConsoleCommandTooLong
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
  | StorageErrors.NotCompressing
  | OpsErrors.OperationBusy
  | OpsErrors.OperationNotRecoverable
  | OpsErrors.BudgetExceeded
  | UnitErrors.DiskLimitExceeded
  | UnitErrors.EngineRecovering
  | EngineErrors.EngineOffline
  | EngineErrors.EngineError
  | EngineErrors.EngineBadRequest
  | EngineErrors.EngineNotFound
  | EngineErrors.EngineConflict
  | BackupStoreErrors.BackupStoreError
  | BackupStoreErrors.BackupDestinationInvalid
  | BackupErrors.UploadTooLarge
  | SystemErrors.LoginThrottled
  | SystemErrors.PairingInvalid
  | SystemErrors.PairingsFull
  | SystemErrors.SystemBackupFailed
  | SystemErrors.UpdaterUnavailable
  | StoreErrors.StoreError
  | StoreErrors.StoreBusy
  | StoreErrors.StoreFull
  | StoreErrors.FailpointTriggered
  | StoreErrors.SecretDecryptError
  | StoreErrors.SecretNotFound
  | SqlError.SqlError;

type Problem =
  | Errors.Unauthenticated
  | Errors.Forbidden
  | Errors.NotFound
  | Errors.Conflict
  | Errors.Busy
  | Errors.ValidationProblem;

const conflict = (
  code: Errors.ConflictCode,
  detail: string,
  capacity?: ReadonlyArray<Errors.Capacity>,
) => Errors.Conflict.make(capacity === undefined ? { code, detail } : { code, detail, capacity });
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

const defect = () => undefined;
const unauthenticated = () => Errors.Unauthenticated.make({});

const notFound = (id: string) => Errors.NotFound.make({ id });

type Outage =
  | Errors.EngineOffline
  | Errors.Unavailable
  | Errors.TooManyRequests
  | Errors.PayloadTooLarge;

const handlers = {
  NotFound: (missing) => notFound(missing.resource),
  Conflict: (clash) => conflict(clash.code, clash.detail),
  Invalid: (bad) => invalid(bad.code, bad.detail, bad.pointer),
  Unauthenticated: unauthenticated,
  InvalidCredentials: unauthenticated,
  InvalidBootstrapToken: unauthenticated,
  Forbidden: (refused) => forbidden(refused.reason, refused.missing, refused.extendUrl),
  GrantCeilingExceeded: (refused) =>
    forbidden(
      "You can only grant permissions you have on this resource.",
      refused.missing,
      refused.extendUrl,
    ),
  InviteInvalid: () => notFound("invite"),
  PairingInvalid: () => notFound("pairing"),
  PairingsFull: (full) =>
    Errors.TooManyRequests.make({ retryAfterSeconds: full.retryAfterSeconds }),
  BootstrapAlreadyCompleted: () => conflict("bootstrap_completed", "This node is already set up."),
  LoginThrottled: (throttled) =>
    Errors.TooManyRequests.make({ retryAfterSeconds: throttled.retryAfterSeconds }),
  SystemBackupFailed: (failed) =>
    Errors.Unavailable.make({ service: "backup_store", detail: failed.detail }),
  UpdaterUnavailable: (failed) =>
    Errors.Unavailable.make({ service: "updater", detail: failed.detail }),
  FilesNotFound: filesProblem,
  FilesExist: filesProblem,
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
  NotCompressing: (not) => conflict("operation_not_stoppable", not.message),
  ConsoleNotAttached: () =>
    conflict(
      "console_not_attached",
      "The console is disconnected. Start the server or wait for it to reconnect.",
    ),
  ConsoleCommandTooLong: (error) => conflict("console_command_too_long", error.message),
  ConsoleWriteFailed: () =>
    conflict("console_write_failed", "The console did not accept the command."),
  FilesOverDiskLimit: filesProblem,
  UploadRejected: filesProblem,
  OperationBusy: (busy) =>
    Errors.Busy.make({
      locks: busy.locks,
      ...(busy.operations === undefined ? {} : { operations: busy.operations }),
    }),
  TemplateError: (bad) => invalid("template_error", bad.detail),
  KeyPatchError: (bad) => invalid("key_patch_error", bad.message),
  FilesPathRefused: filesProblem,
  FilesHelperFailed: filesProblem,
  EngineOffline: (error) =>
    error.containerId === undefined
      ? Errors.EngineOffline.make({})
      : Errors.Unavailable.make({ service: "container", detail: error.message }),
  EngineRecovering: (recovering) =>
    Errors.Unavailable.make({ service: "engine", detail: recovering.message }),
  BackupStoreError: () => Errors.Unavailable.make({ service: "backup_store" }),
  BackupDestinationInvalid: (bad) => conflict("backup_destination_invalid", bad.detail),
  UploadTooLarge: (big) =>
    Errors.PayloadTooLarge.make({ detail: big.detail, limitBytes: big.limitBytes }),
  ConsoleRingError: defect,
  HostFsError: (error) =>
    error.detail === NOT_THE_VOLUME
      ? conflict(
          "volume_unavailable",
          "The files of this volume are not in its directory on the node. Its disk is probably not mounted. Nothing was deleted. Node Health says what to do.",
        )
      : undefined,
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
} satisfies {
  [K in Known["_tag"]]: (
    error: Extract<Known, { readonly _tag: K }>,
  ) => Problem | Outage | undefined;
};

export type ProblemOf<E extends Known> = Exclude<
  ReturnType<(typeof handlers)[E["_tag"]]>,
  undefined
>;

export type Allowed = {
  [K in Known["_tag"]]: ProblemOf<Extract<Known, { readonly _tag: K }>> extends Problem
    ? Extract<Known, { readonly _tag: K }>
    : never;
}[Known["_tag"]];

function translate<E extends Known>(error: E): Effect.Effect<never, ProblemOf<E>>;
function translate(error: Known): Effect.Effect<never, Problem | Outage> {
  const problem = Match.valueTags(error, handlers);
  if (problem === undefined) return Effect.die(error);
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
