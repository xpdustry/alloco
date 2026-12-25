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
  SharedRefusals,
  UnitParams,
  created,
  removed,
} from "./Endpoints.ts";

const PathQuery = { path: Files.FilePath };
const UploadParams = { uploadId: Ids.UploadId };

const RangeHeaders = {
  range: Schema.optional(
    Schema.String.annotate({
      description:
        "Single byte range (`bytes=0-1023`, `bytes=1024-`, or `bytes=-512`). Multiple or unsupported ranges return the full file.",
    }),
  ),
  "if-range": Schema.optional(
    Schema.String.annotate({
      description:
        "Conditional range header. Because this route does not expose a validator, any `If-Range` value returns the full file.",
    }),
  ),
};

export class FilesGroup extends HttpApiGroup.make("files")
  .add(
    HttpApiEndpoint.get("listFileRoots", "/units/:unitId/files/roots", {
      params: UnitParams,
      success: Files.FileRoots,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listFiles", "/units/:unitId/files", {
      params: UnitParams,
      query: PathQuery,
      success: Files.FileListing,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("readFile", "/units/:unitId/files/content", {
      params: UnitParams,
      query: PathQuery,
      success: Files.FileContent,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("downloadFile", "/units/:unitId/files/download", {
      params: UnitParams,
      headers: RangeHeaders,
      query: PathQuery,
      success: Files.FileDownload,
      error: [...SharedRefusals, RangeNotSatisfiable],
    }),
    HttpApiEndpoint.get("searchFile", "/units/:unitId/files/search", {
      params: UnitParams,
      query: {
        ...PathQuery,
        query: Files.SearchText,
        caseSensitive: Schema.optional(
          Query.flag.annotate({
            description: "`true` matches letter case exactly. Defaults to `false`.",
          }),
        ),
        limit: Schema.optional(
          Schema.FiniteFromString.check(
            Schema.isInt(),
            Schema.isBetween({ minimum: 1, maximum: Files.SEARCH_LIMIT }),
          ).annotate({
            description: `Maximum number of matches to return (up to ${Files.SEARCH_LIMIT}). Defaults to ${Files.SEARCH_DEFAULT_LIMIT}.`,
          }),
        ),
      },
      success: Files.FileSearched,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("previewFile", "/units/:unitId/files/media", {
      params: UnitParams,
      headers: RangeHeaders,
      query: PathQuery,
      success: Files.FileMedia,
      error: [...SharedRefusals, RangeNotSatisfiable],
    }),
    HttpApiEndpoint.put("writeFile", "/units/:unitId/files/content", {
      params: UnitParams,
      headers: {
        "if-match": Schema.optional(
          Files.FileVersion.annotate({
            description:
              "Expected file `ETag` from a prior read; returns `stale_revision` if the file changed. Pass `*` to overwrite unconditionally. Required unless `createOnly` is true.",
          }),
        ),
      },
      query: {
        ...PathQuery,
        createOnly: Schema.optional(
          Query.flag.annotate({
            description:
              "When `true`, returns `already_exists` if an entry already exists at `path`.",
          }),
        ),
      },
      payload: Files.FileBytes,
      success: Files.FileSaved,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("makeDirectory", "/units/:unitId/files/mkdir", {
      params: UnitParams,
      payload: Files.FileTarget,
      success: removed,
      error: SharedRefusals,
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
      error: SharedRefusals,
    }),
    HttpApiEndpoint.put("appendUploadChunk", "/uploads/:uploadId/chunks", {
      params: UploadParams,
      query: { offset: Query.seq },
      payload: Files.FileBytes,
      success: Files.Upload,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("completeUpload", "/uploads/:uploadId/complete", {
      params: UploadParams,
      success: accepted,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("abortUpload", "/uploads/:uploadId", {
      params: UploadParams,
      success: removed,
      error: SharedRefusals,
    }),
  )
  .middleware(Authentication) {}
