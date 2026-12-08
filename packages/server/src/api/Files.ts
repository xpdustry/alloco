import {
  Api,
  type Backups,
  Errors,
  FileMode,
  Files as Wire,
  type Ids,
  type Principal,
} from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api";

import type { ApprovalRequired } from "#access/Errors.ts";
import { Files } from "#storage/Files.ts";
import { versionOf, type WriteBase } from "#storage/files/PathAccess.ts";
import { Invalid } from "#store/Errors.ts";

import { asCaller, approved } from "./Callers.ts";
import * as EngineGate from "./EngineGate.ts";
import { type Known, concealed, problems, settled } from "./ProblemMap.ts";

const accepted = (operationId: Ids.OperationId): Backups.OperationAccepted => ({ operationId });

type Listing = Effect.Success<ReturnType<Files["Service"]["listDir"]>>;
type Upload = Effect.Success<ReturnType<Files["Service"]["createUpload"]>>;

const listingOf = (path: string, listing: Listing): Wire.FileListing => ({
  path,
  entries: Arr.map(listing.entries, (entry) => ({
    name: entry.name,
    type: entry.type,
    size: entry.size,
    modifiedAt: DateTime.makeUnsafe(entry.modifiedAt * 1000),
    mode: FileMode.toOctal(entry.mode),
    ...(entry.managed === undefined ? {} : { managed: entry.managed }),
  })),
  truncated: listing.truncated,
});

const uploadOf = (upload: Upload): Wire.Upload => ({
  ...upload,
  expiresAt: DateTime.makeUnsafe(upload.expiresAt),
});

/** Preserves 404s for requested file paths while rewriting any other NotFound (hidden unit or missing volume) to the unit ID. */
const onUnit =
  (unitId: Ids.UnitId, ...paths: ReadonlyArray<string>) =>
  <A, P extends { readonly _tag: string }, R>(effect: Effect.Effect<A, P, R>) =>
    Effect.mapError(effect, (problem) =>
      problem._tag === "NotFound" && "id" in problem && !Arr.contains(paths, problem.id)
        ? Errors.NotFound.make({ id: unitId })
        : problem,
    );

/**
 * An RFC 6266 attachment named after the file: an ASCII `filename` for old clients, and the exact
 * name as RFC 8187 `filename*` (UTF-8, percent-encoded) for the rest.
 */
const attachment = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const ascii = name.replaceAll(/[^\x20-\x7e]|["\\%]/gu, "_");
  const exact = encodeURIComponent(name).replaceAll(
    /['()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${exact}`;
};

const baseOf = (path: string, createOnly: boolean, ifMatch: string | undefined) =>
  createOnly
    ? Effect.succeed<WriteBase>({ createOnly: true })
    : ifMatch === undefined
      ? Effect.fail(
          Invalid.make({
            code: "version_required",
            detail: `Send the version you read for ${path}, * to overwrite any version, or createOnly to create a new file.`,
          }),
        )
      : Effect.succeed<WriteBase>({ ifMatch });

export const layer = HttpApiBuilder.group(
  Api,
  "files",
  Effect.fn("Files.handlers")(function* (handlers) {
    const files = yield* Files;
    const engine = yield* EngineGate.make;

    // File mutations run in a contained worker and require the engine to be ready.
    const inWorker = <E extends Known>(
      principal: Principal,
      unitId: Ids.UnitId,
      call: Effect.Effect<Ids.OperationId, E | ApprovalRequired>,
    ) =>
      engine.gated(
        principal,
        [{ action: "files.write", targets: { unit: unitId } }],
        Effect.map(call, accepted),
      );

    return handlers
      .handle("listFileRoots", ({ params }) =>
        asCaller((principal) =>
          problems(files.listRoots(principal, params.unitId)).pipe(
            Effect.map((mounts) => ({ mounts })),
            onUnit(params.unitId),
          ),
        ),
      )
      .handle("listFiles", ({ params, query }) =>
        asCaller((principal) =>
          problems(files.listDir(principal, params.unitId, query.path)).pipe(
            Effect.map((listing) => listingOf(query.path, listing)),
            onUnit(params.unitId, query.path),
          ),
        ),
      )
      .handle("readFile", ({ params, query }) =>
        asCaller((principal) =>
          problems(files.readFile(principal, params.unitId, query.path)).pipe(
            Effect.map((read) =>
              HttpApiSchema.withHeaders({
                body: read.content,
                headers: {
                  [Wire.FILE_MODE_HEADER]: FileMode.toOctal(read.mode),
                  [Wire.FILE_VERSION_HEADER]: read.version,
                },
              }),
            ),
            onUnit(params.unitId, query.path),
          ),
        ),
      )
      .handle("downloadFile", ({ params, query }) =>
        asCaller((principal) =>
          problems(files.download(principal, params.unitId, query.path)).pipe(
            Effect.map((download) =>
              HttpServerResponse.stream(download.content, {
                contentType: "application/octet-stream",
                contentLength: download.bytes,
                headers: {
                  "content-disposition": attachment(query.path),
                  "cache-control": "no-store",
                  "x-content-type-options": "nosniff",
                },
              }),
            ),
            onUnit(params.unitId, query.path),
          ),
        ),
      )
      .handle("writeFile", ({ headers, params, payload, query }) =>
        asCaller((principal) =>
          settled(
            Effect.flatMap(
              baseOf(query.path, query.createOnly === true, headers["if-match"]),
              (base) =>
                Effect.as(
                  files.writeFile(
                    principal,
                    params.unitId,
                    query.path,
                    payload,
                    approved(headers),
                    base,
                  ),
                  { version: versionOf(payload) },
                ),
            ),
          ).pipe(onUnit(params.unitId, query.path)),
        ),
      )
      .handle("makeDirectory", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(files.mkdir(principal, params.unitId, payload.path, approved(headers))).pipe(
            onUnit(params.unitId, payload.path),
          ),
        ),
      )
      .handle("renameFile", ({ headers, params, payload }) =>
        asCaller((principal) =>
          inWorker(
            principal,
            params.unitId,
            files.rename(principal, params.unitId, payload.from, payload.to, approved(headers)),
          ).pipe(onUnit(params.unitId, payload.from, payload.to)),
        ),
      )
      .handle("deleteFile", ({ headers, params, payload }) =>
        asCaller((principal) =>
          inWorker(
            principal,
            params.unitId,
            files.remove(principal, params.unitId, payload.path, approved(headers)),
          ).pipe(onUnit(params.unitId, payload.path)),
        ),
      )
      .handle("extractArchive", ({ headers, params, payload }) =>
        asCaller((principal) =>
          inWorker(
            principal,
            params.unitId,
            files.extractArchive(
              principal,
              params.unitId,
              payload.archive,
              payload.into,
              payload.replace,
              approved(headers),
            ),
          ).pipe(onUnit(params.unitId, payload.archive, payload.into)),
        ),
      )
      .handle("compressArchive", ({ headers, params, payload }) =>
        asCaller((principal) =>
          inWorker(
            principal,
            params.unitId,
            files.compressArchive(
              principal,
              params.unitId,
              payload.source,
              payload.archive,
              payload.replace,
              approved(headers),
            ),
          ).pipe(onUnit(params.unitId, payload.source, payload.archive)),
        ),
      )
      .handle("createUpload", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            Effect.map(
              files.createUpload(
                principal,
                params.unitId,
                payload.path,
                payload.totalBytes,
                approved(headers),
                payload.ifMatch === null ? { createOnly: true } : { ifMatch: payload.ifMatch },
              ),
              uploadOf,
            ),
          ).pipe(onUnit(params.unitId, payload.path)),
        ),
      )
      .handle("appendUploadChunk", ({ headers, params, payload, query }) =>
        asCaller((principal) =>
          settled(
            Effect.map(
              files.appendChunk(
                principal,
                params.uploadId,
                query.offset,
                payload,
                approved(headers),
              ),
              uploadOf,
            ),
          ).pipe(concealed(params.uploadId)),
        ),
      )
      .handle("completeUpload", ({ headers, params }) =>
        asCaller((principal) =>
          settled(
            Effect.map(
              files.completeUpload(principal, params.uploadId, approved(headers)),
              accepted,
            ),
          ).pipe(concealed(params.uploadId)),
        ),
      )
      .handle("abortUpload", ({ headers, params }) =>
        asCaller((principal) =>
          settled(files.abortUpload(principal, params.uploadId, approved(headers))).pipe(
            concealed(params.uploadId),
          ),
        ),
      );
  }),
);
