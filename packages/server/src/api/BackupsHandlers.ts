import { Api, Backups as Wire } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as Stream from "effect/Stream";

import { BackupPolicies } from "#backups/BackupPolicies.ts";
import { Backups } from "#backups/Backups.ts";
import { Conflict, Invalid } from "#store/StoreErrors.ts";

import { accepted, as, by, engineGate } from "./HandlerContext.ts";

const MEDIA_TYPES: { readonly [Format in Wire.ArchiveFormat]: string } = {
  tar: "application/x-tar",
  "tar.gz": "application/gzip",
  "tar.bz2": "application/x-bzip2",
  "tar.xz": "application/x-xz",
  "tar.zst": "application/zstd",
  zip: "application/zip",
};

export const layer = HttpApiBuilder.group(
  Api,
  "backups",
  Effect.fn("Backups.handlers")(function* (handlers) {
    const policies = yield* BackupPolicies;
    const backups = yield* Backups;
    const engine = yield* engineGate;

    return handlers
      .handleRaw(
        "uploadVolumeArchive",
        by((who, { params, request, headers }) =>
          Effect.gen(function* () {
            const content = headers["content-length"];
            const declaredBytes = content ?? headers[Wire.UPLOAD_LENGTH_HEADER];
            if (declaredBytes !== (headers[Wire.UPLOAD_LENGTH_HEADER] ?? declaredBytes)) {
              return yield* Invalid.make({
                code: "length_required",
                detail: "Content-Length and X-Upload-Length must match.",
              });
            }
            const body = Stream.mapError(request.stream, () =>
              Conflict.make({ code: "upload_rejected", detail: "The archive's upload broke off." }),
            );
            return yield* backups.upload(who, params.volumeId, { declaredBytes, body });
          }),
        ),
      )
      .handleAll({
        listBackupPolicies: by((who, { params }) =>
          policies.list(who, params.orgId).pipe(as("policies")),
        ),
        createBackupPolicy: by((who, { params, payload }) =>
          policies.create(who, params.orgId, payload),
        ),
        updateBackupPolicy: by((who, { params, payload }) =>
          policies.update(who, params.policyId, payload),
        ),
        deleteBackupPolicy: by((who, { params, query: { replacement = null } }) =>
          Effect.asVoid(policies.delete(who, params.policyId, replacement)),
        ),
        listBackups: by((who, { params }) =>
          backups.list(who, params.projectId).pipe(as("backups")),
        ),
        getBackup: by((who, { params }) => backups.get(who, params.backupId).pipe(as("backup"))),
        deleteBackup: by((who, { params }) => backups.delete(who, params.backupId)),
        backUpVolume: by((who, { params, query }) =>
          backups.backupChecks(params.volumeId).pipe(
            Effect.flatMap((checks) => engine.admits(who, checks)),
            Effect.andThen(backups.backup(who, params.volumeId, query.kind ?? "manual")),
          ),
        ),
        downloadBackup: by((who, { params }) =>
          Effect.map(backups.download(who, params.backupId), (archive) =>
            // Its headers go out before the bytes are read, so a reader checks x-alloco-sha256.
            HttpServerResponse.stream(archive.bytes, {
              contentType: MEDIA_TYPES[archive.format],
              contentLength: archive.sizeBytes,
              headers: {
                "content-disposition": `attachment; filename="${params.backupId}.${archive.format}"`,
                "x-alloco-sha256": archive.sha256,
                [Wire.DOWNLOAD_LENGTH_HEADER]: String(archive.sizeBytes),
                "cache-control": "no-store",
              },
            }),
          ),
        ),
        restoreBackup: by((who, { params, payload: { keepStopped = false, volumeId } }) =>
          backups.restoreChecks(params.backupId, volumeId).pipe(
            Effect.flatMap((checks) => engine.admits(who, checks)),
            Effect.andThen(
              accepted(backups.restore(who, params.backupId, { keepStopped, volumeId })),
            ),
          ),
        ),
      });
  }),
);
