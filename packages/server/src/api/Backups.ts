import { Api, type Backups as Wire, type Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { BackupPolicies } from "#lifecycle/BackupPolicies.ts";
import { Backups } from "#lifecycle/Backups.ts";

import { asCaller, approved } from "./Callers.ts";
import * as EngineGate from "./EngineGate.ts";
import { referenced } from "./Named.ts";
import { concealed, problems, problemsUpstream, settled, settledUpstream } from "./ProblemMap.ts";

type Record = Effect.Success<ReturnType<Backups["Service"]["get"]>>["value"];

const backupOf = (backup: Record): Wire.Backup => backup;

const accepted = (operationId: Ids.OperationId): Wire.OperationAccepted => ({ operationId });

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
      .handle("createBackupPolicy", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            Effect.andThen(
              authorizer.sees(principal, [
                { id: params.orgId },
                ...referenced("backups.createBackupPolicy", { body: payload }),
              ]),
              policies.create(principal, params.orgId, payload, approved(headers)),
            ),
          ),
        ),
      )
      .handle("updateBackupPolicy", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            Effect.andThen(
              authorizer.sees(principal, [
                { id: params.policyId },
                ...referenced("backups.updateBackupPolicy", { body: payload }),
              ]),
              policies.update(principal, params.policyId, payload, approved(headers)),
            ),
          ).pipe(concealed(params.policyId)),
        ),
      )
      .handle("deleteBackupPolicy", ({ headers, params, query }) =>
        asCaller((principal) =>
          settled(
            Effect.andThen(
              authorizer.sees(principal, [
                { id: params.policyId },
                ...referenced("backups.deleteBackupPolicy", { query }),
              ]),
              policies.delete(
                principal,
                params.policyId,
                query.replacement ?? null,
                approved(headers),
              ),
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
      .handle("deleteBackup", ({ headers, params }) =>
        asCaller((principal) =>
          settledUpstream(backups.delete(principal, params.backupId, approved(headers))).pipe(
            concealed(params.backupId),
          ),
        ),
      )
      .handle("backUpVolume", ({ headers, params }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              [{ action: "backup.create", targets: { volume: params.volumeId } }],
              Effect.map(backups.backup(principal, params.volumeId, approved(headers)), accepted),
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
                contentType: archive.format === "tar" ? "application/x-tar" : "application/zstd",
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
      .handle("restoreBackup", ({ headers, params, payload }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              backups.restoreChecks(params.backupId, payload.volumeId),
              Effect.map(
                backups.restore(
                  principal,
                  params.backupId,
                  { keepStopped: payload.keepStopped ?? false, volumeId: payload.volumeId },
                  approved(headers),
                ),
                accepted,
              ),
            )
            .pipe(concealed(params.backupId)),
        ),
      );
  }),
);
