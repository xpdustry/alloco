import { Api, Backups as Wire, type Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as Stream from "effect/Stream";

import { Authorizer } from "#access/Authorizer.ts";
import { BackupPolicies } from "#backups/BackupPolicies.ts";
import { Backups } from "#backups/BackupService.ts";
import { Conflict, Invalid } from "#store/StoreErrors.ts";

import * as EngineGate from "./EngineGate.ts";
import { asCaller, call, snapshot } from "./HandlerContext.ts";
import { concealed, problems } from "./ProblemMap.ts";
import { extractResourceReferences } from "./RequestResourceReferences.ts";

const accepted = (operationId: Ids.OperationId): Wire.OperationAccepted => ({ operationId });

const declaredOf = (content: number | undefined, upload: number | undefined) =>
  content !== undefined && upload !== undefined && content !== upload
    ? Invalid.make({
        code: "length_required",
        detail: "Content-Length and X-Upload-Length must match.",
      })
    : Effect.succeed(content ?? upload);

const brokenOff = () =>
  Conflict.make({ code: "upload_rejected", detail: "The archive's upload broke off." });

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
    const engine = yield* EngineGate.make;
    const authorizer = yield* Authorizer;

    return handlers
      .handle("listBackupPolicies", ({ params }) =>
        snapshot("policies", policies.list, params.orgId),
      )
      .handle("createBackupPolicy", ({ params, payload }) =>
        call((principal) =>
          Effect.andThen(
            authorizer.sees(principal, [
              { id: params.orgId },
              ...extractResourceReferences("backups.createBackupPolicy", { body: payload }),
            ]),
            policies.create(principal, params.orgId, payload),
          ),
        ),
      )
      .handle("updateBackupPolicy", ({ params, payload }) =>
        call((principal) =>
          Effect.andThen(
            authorizer.sees(principal, [
              { id: params.policyId },
              ...extractResourceReferences("backups.updateBackupPolicy", { body: payload }),
            ]),
            policies.update(principal, params.policyId, payload),
          ),
        ).pipe(concealed(params.policyId)),
      )
      .handle("deleteBackupPolicy", ({ params, query }) =>
        call((principal) =>
          Effect.andThen(
            authorizer.sees(principal, [
              { id: params.policyId },
              ...extractResourceReferences("backups.deleteBackupPolicy", { query }),
            ]),
            policies.delete(principal, params.policyId, query.replacement ?? null),
          ).pipe(Effect.asVoid),
        ).pipe(concealed(params.policyId)),
      )
      .handle("listBackups", ({ params }) => snapshot("backups", backups.list, params.projectId))
      .handle("getBackup", ({ params }) =>
        snapshot("backup", backups.get, params.backupId).pipe(concealed(params.backupId)),
      )
      .handle("deleteBackup", ({ params }) =>
        asCaller((principal) =>
          problems(backups.delete(principal, params.backupId)).pipe(concealed(params.backupId)),
        ),
      )
      .handle("backUpVolume", ({ params, query }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              backups.backupChecks(params.volumeId),
              backups.backup(principal, params.volumeId, query.kind ?? "manual"),
            )
            .pipe(concealed(params.volumeId)),
        ),
      )
      .handle("downloadBackup", ({ params }) =>
        asCaller((principal) =>
          problems(backups.download(principal, params.backupId)).pipe(
            // HTTP headers are sent before streaming starts; readers verify integrity against x-alloco-sha256 if the stream truncates.
            Effect.map((archive) =>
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
            concealed(params.backupId),
          ),
        ),
      )
      .handleRaw("uploadVolumeArchive", ({ params, request, headers }) =>
        asCaller((principal) =>
          problems(
            Effect.flatMap(
              declaredOf(headers["content-length"], headers[Wire.UPLOAD_LENGTH_HEADER]),
              (declaredBytes) =>
                backups.upload(principal, params.volumeId, {
                  declaredBytes,
                  body: Stream.mapError(request.stream, brokenOff),
                }),
            ),
          ).pipe(concealed(params.volumeId)),
        ),
      )
      .handle("restoreBackup", ({ params, payload }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              backups.restoreChecks(params.backupId, payload.volumeId),
              Effect.map(
                backups.restore(principal, params.backupId, {
                  keepStopped: payload.keepStopped ?? false,
                  volumeId: payload.volumeId,
                }),
                accepted,
              ),
            )
            .pipe(concealed(params.backupId)),
        ),
      );
  }),
);
