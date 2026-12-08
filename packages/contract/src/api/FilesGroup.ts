/**
 * Endpoint group for unit volume files: listing, reading, writing, archives, and chunked uploads.
 * Renames, deletions, archives and completing an upload answer `202` with the operation doing
 * them (a large extract outlasts any HTTP request); its `problem` says why one was refused.
 */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Files from "../Files.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import {
  accepted,
  Approved,
  EngineRefusals,
  Query,
  Refusals,
  UnitParams,
  changed,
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
    HttpApiEndpoint.put("writeFile", "/units/:unitId/files/content", {
      params: UnitParams,
      headers: {
        ...Approved,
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
      success: changed(Files.FileSaved),
      error: Refusals,
    }),
    HttpApiEndpoint.post("makeDirectory", "/units/:unitId/files/mkdir", {
      params: UnitParams,
      headers: Approved,
      payload: Files.FileTarget,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.post("renameFile", "/units/:unitId/files/rename", {
      params: UnitParams,
      headers: Approved,
      payload: Files.FileRename,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("deleteFile", "/units/:unitId/files/delete", {
      params: UnitParams,
      headers: Approved,
      payload: Files.FileTarget,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("extractArchive", "/units/:unitId/files/extract", {
      params: UnitParams,
      headers: Approved,
      payload: Files.ArchiveExtract,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("compressArchive", "/units/:unitId/files/compress", {
      params: UnitParams,
      headers: Approved,
      payload: Files.ArchiveCompress,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.post("createUpload", "/units/:unitId/uploads", {
      params: UnitParams,
      headers: Approved,
      payload: Files.UploadCreate,
      success: created(Files.Upload),
      error: Refusals,
    }),
    HttpApiEndpoint.put("appendUploadChunk", "/uploads/:uploadId/chunks", {
      params: UploadParams,
      headers: Approved,
      query: { offset: Query.seq },
      payload: Files.FileBytes,
      success: changed(Files.Upload),
      error: Refusals,
    }),
    HttpApiEndpoint.post("completeUpload", "/uploads/:uploadId/complete", {
      params: UploadParams,
      headers: Approved,
      success: accepted,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("abortUpload", "/uploads/:uploadId", {
      params: UploadParams,
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
