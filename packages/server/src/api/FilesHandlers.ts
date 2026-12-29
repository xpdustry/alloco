import { Api, FileMode, Files as Wire, type Ids, Media, type Principal } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api";

import { refused, versionOf } from "#storage/files/PathAccess.ts";
import * as TextSearch from "#storage/files/TextSearch.ts";
import { UnitFiles } from "#storage/UnitFiles.ts";
import { Invalid } from "#store/StoreErrors.ts";

import * as DownloadResponse from "./ArchiveDownload.ts";
import * as ByteRanges from "./ByteRanges.ts";
import { accepted, by, engineGate } from "./HandlerContext.ts";
import { MEDIA_POLICY } from "./HttpSecurity.ts";

type Listing = Effect.Success<ReturnType<UnitFiles["Service"]["listDir"]>>;
type Upload = Effect.Success<ReturnType<UnitFiles["Service"]["createUpload"]>>;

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

/**
 * An RFC 6266 disposition named after the file: an ASCII `filename` for old clients, and the exact
 * name as RFC 8187 `filename*` (UTF-8, percent-encoded) for the rest.
 */
const disposition = (type: "attachment" | "inline", path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const ascii = name.replaceAll(/[^\x20-\x7e]|["\\%]/gu, "_");
  const exact = encodeURIComponent(name).replaceAll(
    /['()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${exact}`;
};

type Download = Effect.Success<ReturnType<UnitFiles["Service"]["download"]>>;

/**
 * The file whole, or the one range asked for (RFC 9110 §14): `206` with its `Content-Range`, or
 * `416` past the end. `range` is `undefined` when an `If-Range` came along: neither route offers a
 * validator one could match (§13.1.5), so the whole file is sent.
 */
const rangedOf = (
  download: Download,
  range: string | undefined,
  contentType: string,
  base: Readonly<Record<string, string>>,
) => {
  const headers = {
    ...base,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...(download.secret ? { [Wire.FILE_SECRET_HEADER]: "rendered" } : {}),
  };
  const asked = ByteRanges.ask(range, download.bytes);
  switch (asked._tag) {
    case "unsatisfiable":
      return Effect.succeed(
        HttpServerResponse.empty({
          status: 416,
          headers: { ...headers, "content-range": ByteRanges.contentRange(download.bytes) },
        }),
      );
    case "range":
      return DownloadResponse.response(download.open, download.content(asked.range), {
        offset: asked.range.offset,
        status: 206,
        contentType,
        contentLength: asked.range.length,
        headers: {
          ...headers,
          "content-range": ByteRanges.contentRange(download.bytes, asked.range),
        },
      });
    case "whole":
      return DownloadResponse.response(download.open, download.content(), {
        contentType,
        contentLength: download.bytes,
        headers,
      });
  }
};

/** `Range`, unless an `If-Range` makes it conditional on a validator these routes never send. */
const rangeOf = (headers: {
  readonly range?: string | undefined;
  readonly "if-range"?: string | undefined;
}) => (headers["if-range"] === undefined ? headers.range : undefined);

/** The file inline, typed by its extension, whole or the one range a player seeks to. */
const mediaOf = (path: string, range: string | undefined, download: Download) => {
  const media = Media.of(path);
  if (media === undefined) {
    return Effect.fail(refused(path, "not an image, video or audio file a browser shows"));
  }
  return rangedOf(download, range, media.contentType, {
    "content-disposition": disposition("inline", path),
    "content-security-policy": MEDIA_POLICY,
  });
};

const NEW_FILE = { createOnly: true } as const;

export const layer = HttpApiBuilder.group(
  Api,
  "files",
  Effect.fn("Files.handlers")(function* (handlers) {
    const files = yield* UnitFiles;
    const engine = yield* engineGate;

    /** Files are changed by a worker in its own container, so the engine has to be up. */
    const inWorker = <E, R>(
      who: Principal,
      unit: Ids.UnitId,
      change: Effect.Effect<Ids.OperationId, E, R>,
    ) =>
      Effect.andThen(
        engine.admits(who, [{ action: "files.write", targets: { unit } }]),
        accepted(change),
      );

    return handlers.handleAll({
      listFileRoots: by((who, { params }) =>
        Effect.map(files.listRoots(who, params.unitId), (mounts) => ({ mounts })),
      ),
      listFiles: by((who, { params, query: { path } }) =>
        Effect.map(files.listDir(who, params.unitId, path), (listing) => listingOf(path, listing)),
      ),
      readFile: by((who, { params, query }) =>
        Effect.map(files.readFile(who, params.unitId, query.path), (read) =>
          HttpApiSchema.withHeaders({
            body: read.content,
            headers: {
              [Wire.FILE_MODE_HEADER]: FileMode.toOctal(read.mode),
              [Wire.FILE_VERSION_HEADER]: read.version,
              ...(read.secret ? { [Wire.FILE_SECRET_HEADER]: "rendered" as const } : {}),
            },
          }),
        ),
      ),
      downloadFile: by((who, { headers, params, query: { path } }) =>
        Effect.flatMap(files.download(who, params.unitId, path), (download) =>
          rangedOf(download, rangeOf(headers), "application/octet-stream", {
            "content-disposition": disposition("attachment", path),
          }),
        ),
      ),
      previewFile: by((who, { headers, params, query: { path } }) =>
        Effect.flatMap(files.download(who, params.unitId, path), (download) =>
          mediaOf(path, rangeOf(headers), download),
        ),
      ),
      searchFile: by(
        (who, { params, query: { path, limit = Wire.SEARCH_DEFAULT_LIMIT, ...query } }) =>
          Effect.gen(function* () {
            const download = yield* files.download(who, params.unitId, path);
            const result = yield* TextSearch.search(download.content(), {
              query: query.query,
              caseSensitive: query.caseSensitive === true,
              limit,
            }).pipe(Effect.catchTags({ FileUnreadable: ({ reason }) => refused(path, reason) }));
            if (result.isBinary) {
              return yield* refused(path, "not a text file: it holds binary data");
            }
            return HttpApiSchema.withHeaders({
              body: { size: download.bytes, matches: result.matches, truncated: result.truncated },
              headers: download.secret ? { [Wire.FILE_SECRET_HEADER]: "rendered" as const } : {},
            });
          }),
      ),
      writeFile: by((who, { headers, params, payload, query: { path, createOnly } }) =>
        Effect.gen(function* () {
          const ifMatch = headers["if-match"];
          if (createOnly !== true && ifMatch === undefined) {
            return yield* Invalid.make({
              code: "version_required",
              detail: `Send the version you read for ${path}, * to overwrite any version, or createOnly to create a new file.`,
            });
          }
          const base = createOnly === true || ifMatch === undefined ? NEW_FILE : { ifMatch };
          yield* files.writeFile(who, params.unitId, path, payload, base);
          return { version: versionOf(payload) };
        }),
      ),
      makeDirectory: by((who, { params, payload }) =>
        files.mkdir(who, params.unitId, payload.path),
      ),
      renameFile: by((who, { params: { unitId }, payload: { from, to } }) =>
        inWorker(who, unitId, files.rename(who, unitId, from, to)),
      ),
      deleteFile: by((who, { params: { unitId }, payload: { path } }) =>
        inWorker(who, unitId, files.remove(who, unitId, path)),
      ),
      extractArchive: by((who, { params: { unitId }, payload: { archive, into, replace } }) =>
        inWorker(who, unitId, files.extractArchive(who, unitId, archive, into, replace)),
      ),
      compressArchive: by((who, { params: { unitId }, payload: { sources, archive, replace } }) =>
        inWorker(who, unitId, files.compressArchive(who, unitId, sources, archive, replace)),
      ),
      createUpload: by((who, { params, payload: { path, totalBytes, ifMatch } }) =>
        Effect.map(
          files.createUpload(
            who,
            params.unitId,
            path,
            totalBytes,
            ifMatch === null ? NEW_FILE : { ifMatch },
          ),
          uploadOf,
        ),
      ),
      appendUploadChunk: by((who, { params, payload, query }) =>
        Effect.map(files.appendChunk(who, params.uploadId, query.offset, payload), uploadOf),
      ),
      completeUpload: by((who, { params }) => accepted(files.completeUpload(who, params.uploadId))),
      abortUpload: by((who, { params }) => files.abortUpload(who, params.uploadId)),
    });
  }),
);
