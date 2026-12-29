import { HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import { EngineOffline, RangeNotSatisfiable } from "../Errors.ts";
import * as Files from "../Files.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { UnitParams, Query, accepted, created, removed, del, get, post, put } from "./Endpoints.ts";

const PathQuery = { path: Files.FilePath };
const UploadParams = { uploadId: Ids.UploadId };

const RangeHeaders = {
  range: Schema.optional(
    Schema.String.annotate({
      description:
        "Single byte range (`bytes=a-b`, `a-`, or `-n`). Unsupported ranges return full file.",
    }),
  ),
  "if-range": Schema.optional(
    Schema.String.annotate({
      description: "Any value returns the full file.",
    }),
  ),
};

export class FilesGroup extends HttpApiGroup.make("files")
  .add(
    get("listFileRoots", "/units/:unitId/files/roots", {
      params: UnitParams,
      success: Files.FileRoots,
    }),
    get("listFiles", "/units/:unitId/files", {
      params: UnitParams,
      query: PathQuery,
      success: Files.FileListing,
    }),
    get("readFile", "/units/:unitId/files/content", {
      params: UnitParams,
      query: PathQuery,
      success: Files.FileContent,
    }),
    get("downloadFile", "/units/:unitId/files/download", {
      params: UnitParams,
      headers: RangeHeaders,
      query: PathQuery,
      success: Files.FileDownload,
      error: RangeNotSatisfiable,
    }),
    get("searchFile", "/units/:unitId/files/search", {
      params: UnitParams,
      query: {
        ...PathQuery,
        query: Files.SearchText,
        caseSensitive: Schema.optional(
          Query.flag.annotate({
            description: "Match letter case (default `false`).",
          }),
        ),
        limit: Schema.optional(
          Schema.FiniteFromString.check(
            Schema.isInt(),
            Schema.isBetween({ minimum: 1, maximum: Files.SEARCH_LIMIT }),
          ).annotate({
            description: `Max matches (default ${Files.SEARCH_DEFAULT_LIMIT}, max ${Files.SEARCH_LIMIT}).`,
          }),
        ),
      },
      success: Files.FileSearched,
    }),
    get("previewFile", "/units/:unitId/files/media", {
      params: UnitParams,
      headers: RangeHeaders,
      query: PathQuery,
      success: Files.FileMedia,
      error: RangeNotSatisfiable,
    }),
    put("writeFile", "/units/:unitId/files/content", {
      params: UnitParams,
      headers: {
        "if-match": Schema.optional(
          Files.FileVersion.annotate({
            description:
              "Expected `ETag`, or `*` to overwrite. Required unless `createOnly` is true.",
          }),
        ),
      },
      query: {
        ...PathQuery,
        createOnly: Schema.optional(
          Query.flag.annotate({
            description: "Fails with `already_exists` if `path` exists.",
          }),
        ),
      },
      payload: Files.FileBytes,
      success: Files.FileSaved,
    }),
    post("makeDirectory", "/units/:unitId/files/mkdir", {
      params: UnitParams,
      payload: Files.FileTarget,
      success: removed,
    }),
    post("renameFile", "/units/:unitId/files/rename", {
      params: UnitParams,
      payload: Files.FileRename,
      success: accepted,
      error: EngineOffline,
    }),
    post("deleteFile", "/units/:unitId/files/delete", {
      params: UnitParams,
      payload: Files.FileTarget,
      success: accepted,
      error: EngineOffline,
    }),
    post("extractArchive", "/units/:unitId/files/extract", {
      params: UnitParams,
      payload: Files.ArchiveExtract,
      success: accepted,
      error: EngineOffline,
    }),
    post("compressArchive", "/units/:unitId/files/compress", {
      params: UnitParams,
      payload: Files.ArchiveCompress,
      success: accepted,
      error: EngineOffline,
    }),
    post("createUpload", "/units/:unitId/uploads", {
      params: UnitParams,
      payload: Files.UploadCreate,
      success: created(Files.Upload),
    }),
    put("appendUploadChunk", "/uploads/:uploadId/chunks", {
      params: UploadParams,
      query: { offset: Query.seq },
      payload: Files.FileBytes,
      success: Files.Upload,
    }),
    post("completeUpload", "/uploads/:uploadId/complete", {
      params: UploadParams,
      success: accepted,
    }),
    del("abortUpload", "/uploads/:uploadId", { params: UploadParams, success: removed }),
  )
  .middleware(Authentication) {}
