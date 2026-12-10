import { Api, type Backups as Wire, type Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as Stream from "effect/Stream";

import { Authorizer } from "#access/Authorizer.ts";
import { BackupPolicies } from "#lifecycle/BackupPolicies.ts";
import { Backups } from "#lifecycle/Backups.ts";
import { Conflict, Invalid } from "#store/Errors.ts";

import { asCaller } from "./Callers.ts";
import * as EngineGate from "./EngineGate.ts";
import { referenced } from "./Named.ts";
import { concealed, problems, problemsOnUpload, problemsUpstream } from "./ProblemMap.ts";

type Record = Effect.Success<ReturnType<Backups["Service"]["get"]>>["value"];

const backupOf = (backup: Record): Wire.Backup => backup;

const accepted = (operationId: Ids.OperationId): Wire.OperationAccepted => ({ operationId });

/** `Content-Length` as a byte count; `undefined` when absent, refused when not one. */
const declaredOf = (header: string | undefined) => {
  if (header === undefined) return Effect.undefined;
  const bytes = Number(header);
  return /^\d+$/u.test(header) && Number.isSafeInteger(bytes)
    ? Effect.succeed(bytes)
    : Invalid.make({ code: "length_required", detail: "Content-Length is not a byte count." });
};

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
        asCaller((principal) =>
          problems(policies.list(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, policies: value })),
          ),
        ),
      )
      .handle("createBackupPolicy", ({ params, payload }) =>
        asCaller((principal) =>
          problems(
            Effect.andThen(
              authorizer.sees(principal, [
                { id: params.orgId },
                ...referenced("backups.createBackupPolicy", { body: payload }),
              ]),
              policies.create(principal, params.orgId, payload),
            ),
          ),
        ),
      )
      .handle("updateBackupPolicy", ({ params, payload }) =>
        asCaller((principal) =>
          problems(
            Effect.andThen(
              authorizer.sees(principal, [
                { id: params.policyId },
                ...referenced("backups.updateBackupPolicy", { body: payload }),
              ]),
              policies.update(principal, params.policyId, payload),
            ),
          ).pipe(concealed(params.policyId)),
        ),
      )
      .handle("deleteBackupPolicy", ({ params, query }) =>
        asCaller((principal) =>
          problems(
            Effect.andThen(
              authorizer.sees(principal, [
                { id: params.policyId },
                ...referenced("backups.deleteBackupPolicy", { query }),
              ]),
              policies.delete(principal, params.policyId, query.replacement ?? null),
            ).pipe(Effect.asVoid),
          ).pipe(concealed(params.policyId)),
        ),
      )
      .handle("listBackups", ({ params }) =>
        asCaller((principal) =>
          problems(backups.list(principal, params.projectId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, backups: Arr.map(value, backupOf) })),
          ),
        ),
      )
      .handle("getBackup", ({ params }) =>
        asCaller((principal) =>
          problems(backups.get(principal, params.backupId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, backup: backupOf(value) })),
            concealed(params.backupId),
          ),
        ),
      )
      .handle("deleteBackup", ({ params }) =>
        asCaller((principal) =>
          problemsUpstream(backups.delete(principal, params.backupId)).pipe(
            concealed(params.backupId),
          ),
        ),
      )
      .handle("backUpVolume", ({ params, query }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              [{ action: "backup.create", targets: { volume: params.volumeId } }],
              backups.backup(principal, params.volumeId, query.kind ?? "manual"),
            )
            .pipe(concealed(params.volumeId)),
        ),
      )
      .handle("downloadBackup", ({ params }) =>
        asCaller((principal) =>
          problemsUpstream(backups.download(principal, params.backupId)).pipe(
            // HTTP headers are sent before streaming starts; readers verify integrity against x-alloco-sha256 if the stream truncates.
            Effect.map((archive) =>
              HttpServerResponse.stream(archive.bytes, {
                contentType: MEDIA_TYPES[archive.format],
                contentLength: archive.sizeBytes,
                headers: {
                  "content-disposition": `attachment; filename="${params.backupId}.${archive.format}"`,
                  "x-alloco-sha256": archive.sha256,
                  "cache-control": "no-store",
                },
              }),
            ),
            concealed(params.backupId),
          ),
        ),
      )
      .handleRaw("uploadVolumeArchive", ({ params, request }) =>
        asCaller((principal) =>
          problemsOnUpload(
            Effect.flatMap(declaredOf(request.headers["content-length"]), (declaredBytes) =>
              backups.upload(principal, params.volumeId, {
                declaredBytes,
                body: Stream.mapError(request.stream, brokenOff),
              }),
            ),
          ).pipe(Effect.map(backupOf), concealed(params.volumeId)),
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
