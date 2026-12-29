/** What Files refuses, and the problem each refusal answers with: at once, or on its operation. */
import { Errors, Ids, type Runtime } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";

import { StepRefused } from "#ops/OperationErrors.ts";
import { Conflict } from "#store/StoreErrors.ts";

import {
  FilesExist,
  FilesHelperFailed,
  FilesNotFound,
  FilesOverDiskLimit,
  FilesPathRefused,
} from "../StorageErrors.ts";

export const FilesRefusal = Schema.Union([
  Conflict,
  FilesExist,
  FilesHelperFailed,
  FilesNotFound,
  FilesOverDiskLimit,
  FilesPathRefused,
]);
export type FilesRefusal = typeof FilesRefusal.Type;

const isVolumeId = Schema.is(Ids.VolumeId);

export const overCap = (
  volumeId: string,
  holding: number,
  cap: number,
  incoming = 0,
  resource: "disk" | "inodes" = "disk",
  volumeName?: string,
): Errors.Capacity => ({
  resource,
  ...(isVolumeId(volumeId) ? { volumeId } : {}),
  ...(volumeName === undefined ? {} : { volumeName }),
  requested: holding + incoming,
  available: Math.max(0, cap - holding),
  limit: cap,
});

export const problemOf = (refusal: FilesRefusal): Runtime.OperationProblem =>
  Match.valueTags(refusal, {
    FilesNotFound: ({ path }) => Errors.NotFound.make({ id: path }),
    FilesExist: ({ entries, message }) =>
      Errors.Conflict.make({ code: "already_exists", detail: message, entries }),
    FilesOverDiskLimit: ({ cap, held, incoming, message, resource, used, volumeId, volumeName }) =>
      Errors.Conflict.make({
        code: "disk_limit_exceeded",
        detail: message,
        capacity: [overCap(volumeId, used + held, cap, incoming, resource, volumeName)],
      }),
    FilesPathRefused: ({ message }) =>
      Errors.ValidationProblem.make({ code: "path_refused", detail: message }),
    FilesHelperFailed: ({ detail }) =>
      Errors.ValidationProblem.make({ code: "files_command_failed", detail }),
    Conflict: ({ code, detail }) => Errors.Conflict.make({ code, detail }),
  });

/** Ends the operation failed, with a problem the caller can act on. */
export const refuseStep = (refusal: FilesRefusal) =>
  Effect.fail(StepRefused.make({ reason: refusal.message, problem: problemOf(refusal) }));
