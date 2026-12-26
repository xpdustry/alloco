/**
 * The RFC 9457 problems Files' refusals answer with: at once from `api/ProblemMap.ts`, or recorded
 * on the operation a refused Files step failed (`Runtime.Operation.problem`).
 */
import { Errors, Ids, type Runtime } from "@alloco/contract";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";

import type { Conflict } from "#store/StoreErrors.ts";

import type {
  CompressionStopped,
  CompressionUnconfirmed,
  FilesExist,
  FilesHelperFailed,
  FilesNotFound,
  FilesOverDiskLimit,
  FilesPathRefused,
  UploadRejected,
} from "../StorageErrors.ts";

export type FilesRefusal =
  | FilesExist
  | FilesNotFound
  | FilesPathRefused
  | FilesOverDiskLimit
  | FilesHelperFailed
  | UploadRejected
  | CompressionStopped
  | CompressionUnconfirmed
  | Conflict;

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
    FilesNotFound: (missing) => Errors.NotFound.make({ id: missing.path }),
    FilesExist: (there) =>
      Errors.Conflict.make({
        code: "already_exists",
        detail: there.message,
        entries: there.entries,
      }),
    FilesOverDiskLimit: (over) =>
      Errors.Conflict.make({
        code: "disk_limit_exceeded",
        detail: over.message,
        capacity: [
          over.resource === "inodes"
            ? overCap(
                over.volumeId,
                over.inodesUsed ?? 0,
                over.inodesCap ?? 0,
                over.incomingInodes ?? 0,
                "inodes",
                over.volumeName,
              )
            : overCap(
                over.volumeId,
                over.bytesUsed,
                over.capBytes,
                over.incomingBytes,
                "disk",
                over.volumeName,
              ),
        ],
      }),
    FilesPathRefused: (bad) =>
      Errors.ValidationProblem.make({ code: "path_refused", detail: `${bad.path}: ${bad.reason}` }),
    FilesHelperFailed: (failed) =>
      Errors.ValidationProblem.make({ code: "files_command_failed", detail: failed.detail }),
    CompressionStopped: (stopped) =>
      Errors.Conflict.make({ code: "compression_stopped", detail: stopped.message }),
    CompressionUnconfirmed: (unsure) =>
      Errors.Conflict.make({ code: "compression_unconfirmed", detail: unsure.message }),
    UploadRejected: (refused) =>
      Errors.Conflict.make({ code: "upload_rejected", detail: refused.reason }),
    Conflict: (clash) => Errors.Conflict.make({ code: clash.code, detail: clash.detail }),
  });
