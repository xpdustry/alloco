/**
 * Endpoint group for unit volume files: listing, reading, writing, archives, and chunked uploads.
 * Renames, deletions, archives and completing an upload answer `202` with the operation doing
 * them (a large extract outlasts any HTTP request); its `problem` says why one was refused.
 */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import { RangeNotSatisfiable } from "../Errors.ts";
import * as Files from "../Files.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import {
  accepted,
  EngineRefusals,
  Query,
  Refusals,
  UnitParams,
  created,
  removed,
} from "./Endpoints.ts";

const PathQuery = { path: Files.FilePath };
const UploadParams = { uploadId: Ids.UploadId };

export class FilesGroup extends HttpApiGroup.make("files")
  .add(
    HttpApiEndpoint.get("listFileRoots", "/units/:unitId/files/roots", {
      params: UnitParams,
      success: Files.FileRoots,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listFiles", "/units/:unitId/files", {
      params: UnitParams,
      query: PathQuery,
      success: Files.FileListing,
      error: Refusals,
    }),
    HttpApiEndpoint.get("readFile", "/units/:unitId/files/content", {
      params: UnitParams,
      query: PathQuery,
      success: Files.FileContent,
      error: Refusals,
    }),
    HttpApiEndpoint.get("downloadFile", "/units/:unitId/files/download", {
      params: UnitParams,
      query: PathQuery,
      success: Files.FileDownload,
      error: Refusals,
    }),
    HttpApiEndpoint.get("previewFile", "/units/:unitId/files/media", {
      params: UnitParams,
      headers: {
        range: Schema.optional(
          Schema.String.annotate({
            description:
              "One byte range, so a player can seek: `bytes=0-1023`, `bytes=1024-` or `bytes=-512`.",
          }),
        ),
        "if-range": Schema.optional(
          Schema.String.annotate({
            description:
              "Sends `range` only if the file is unchanged. This route offers no validator to match, so with any `If-Range` the whole file is sent.",
          }),
        ),
      },
      query: PathQuery,
      success: Files.FileMedia,
      error: [...Refusals, RangeNotSatisfiable],
    }),
    HttpApiEndpoint.put("writeFile", "/units/:unitId/files/content", {
      params: UnitParams,
      headers: {
        "if-match": Schema.optional(
          Files.FileVersion.annotate({
            description:
              "The version the save is based on, as the read's `ETag` named it: refused (`stale_revision`) once the file differs. `*` replaces whatever is there. Required unless `createOnly`.",
          }),
        ),
      },
      query: {
        ...PathQuery,
        createOnly: Schema.optional(
          Query.flag.annotate({
            description: "`true` fails `already_exists` rather than replace an entry at `path`.",
          }),
        ),
      },
      payload: Files.FileBytes,
      success: Files.FileSaved,
      error: Refusals,
    }),
    HttpApiEndpoint.post("makeDirectory", "/units/:unitId/files/mkdir", {
      params: UnitParams,
      payload: Files.FileTarget,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.post("renameFile", "/units/:unitId/files/rename", {
      params: UnitParams,
      payload: Files.FileRename,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("deleteFile", "/units/:unitId/files/delete", {
      params: UnitParams,
      payload: Files.FileTarget,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("extractArchive", "/units/:unitId/files/extract", {
      params: UnitParams,
      payload: Files.ArchiveExtract,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("compressArchive", "/units/:unitId/files/compress", {
      params: UnitParams,
      payload: Files.ArchiveCompress,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("createUpload", "/units/:unitId/uploads", {
      params: UnitParams,
      payload: Files.UploadCreate,
      success: created(Files.Upload),
      error: Refusals,
    }),
    HttpApiEndpoint.put("appendUploadChunk", "/uploads/:uploadId/chunks", {
      params: UploadParams,
      query: { offset: Query.seq },
      payload: Files.FileBytes,
      success: Files.Upload,
      error: Refusals,
    }),
    HttpApiEndpoint.post("completeUpload", "/uploads/:uploadId/complete", {
      params: UploadParams,
      success: accepted,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("abortUpload", "/uploads/:uploadId", {
      params: UploadParams,
      success: removed,
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
