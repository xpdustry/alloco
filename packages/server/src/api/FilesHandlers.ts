import {
  Api,
  Errors,
  FileMode,
  Files as Wire,
  type Ids,
  Media,
  type Principal,
} from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpPlatform, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import { refused, versionOf, type WriteBase } from "#storage/files/PathAccess.ts";
import * as TextSearch from "#storage/files/TextSearch.ts";
import { UnitFiles } from "#storage/UnitFiles.ts";
import { Invalid } from "#store/StoreErrors.ts";

import * as EngineGate from "./EngineGate.ts";
import { accepted, asCaller, call } from "./HandlerContext.ts";
import { MEDIA_POLICY } from "./HttpSecurity.ts";
import { type Known, concealed } from "./ProblemMap.ts";

interface ByteRange {
  readonly offset: number;
  readonly length: number;
}

type AskedRange =
  | { readonly _tag: "whole" }
  | { readonly _tag: "range"; readonly range: ByteRange }
  | { readonly _tag: "unsatisfiable" };

const WHOLE_RANGE: AskedRange = { _tag: "whole" };
const UNSATISFIABLE_RANGE: AskedRange = { _tag: "unsatisfiable" };
const RANGE_SPEC = /^bytes=[ \t]*(\d*)-(\d*)[ \t]*$/iu;

const ranged = (first: number, last: number): AskedRange => ({
  _tag: "range",
  range: { offset: first, length: last - first + 1 },
});

/** RFC 9110 `Range: bytes=…` for one range; unrecognized values fall back to the whole file. */
const askRange = (header: string | undefined, size: number): AskedRange => {
  const match = header === undefined ? null : RANGE_SPEC.exec(header);
  if (match === null) return WHOLE_RANGE;
  const [, from = "", to = ""] = match;
  if (from === "") {
    if (to === "") return WHOLE_RANGE;
    const suffix = Number(to);
    if (suffix === 0 || size === 0) return UNSATISFIABLE_RANGE;
    return ranged(Math.max(0, size - suffix), size - 1);
  }
  const first = Number(from);
  if (to !== "" && Number(to) < first) return WHOLE_RANGE;
  if (first >= size) return UNSATISFIABLE_RANGE;
  return ranged(first, to === "" ? size - 1 : Math.min(Number(to), size - 1));
};

const contentRange = (size: number, range?: ByteRange) =>
  range === undefined
    ? `bytes */${size}`
    : `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`;

const downloadResponse = Effect.fn("Download.response")(function* <E, E2>(
  open: Effect.Effect<number | Uint8Array, E, Scope.Scope> | undefined,
  stream: Stream.Stream<Uint8Array, E2>,
  options: {
    readonly contentType: string;
    readonly contentLength: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly status?: number;
    readonly offset?: number;
  },
) {
  const platform = yield* Effect.serviceOption(HttpPlatform.HttpPlatform);
  if (open === undefined || Option.isNone(platform) || platform.value.platform !== "bun") {
    return HttpServerResponse.stream(stream, options);
  }
  const file = yield* open;
  const offset = options.offset ?? 0;
  if (typeof file !== "number") {
    return HttpServerResponse.uint8Array(
      file.subarray(offset, offset + options.contentLength),
      options,
    );
  }
  // Bun borrows numeric fds for sendfile, so pass `/proc/self/fd/<fd>` for an independent fd.
  // `yieldNow` keeps `file` open until Bun reopens it when the response resolves; recheck on Bun upgrades.
  yield* Effect.addFinalizer(() => Effect.yieldNow);
  const served = yield* platform.value
    .fileResponse(`/proc/self/fd/${file}`, {
      ...options,
      bytesToRead: options.contentLength,
    })
    .pipe(Effect.orDie);
  return served.pipe(
    HttpServerResponse.removeHeader("etag"),
    HttpServerResponse.removeHeader("last-modified"),
  );
});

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
  const asked = askRange(range, download.bytes);
  switch (asked._tag) {
    case "unsatisfiable":
      return Effect.succeed(
        HttpServerResponse.empty({
          status: 416,
          headers: { ...headers, "content-range": contentRange(download.bytes) },
        }),
      );
    case "range":
      return downloadResponse(download.open, download.content(asked.range), {
        offset: asked.range.offset,
        status: 206,
        contentType,
        contentLength: asked.range.length,
        headers: {
          ...headers,
          "content-range": contentRange(download.bytes, asked.range),
        },
      });
    case "whole":
      return downloadResponse(download.open, download.content(), {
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
    const files = yield* UnitFiles;
    const engine = yield* EngineGate.make;

    // File mutations run in a contained worker and require the engine to be ready.
    const inWorker = <E extends Known>(
      principal: Principal,
      unitId: Ids.UnitId,
      call: Effect.Effect<Ids.OperationId, E>,
    ) =>
      engine.gated(
        principal,
        [{ action: "files.write", targets: { unit: unitId } }],
        Effect.map(call, accepted),
      );

    return handlers
      .handle("listFileRoots", ({ params }) =>
        call(files.listRoots, params.unitId).pipe(
          Effect.map((mounts) => ({ mounts })),
          onUnit(params.unitId),
        ),
      )
      .handle("listFiles", ({ params, query }) =>
        call(files.listDir, params.unitId, query.path).pipe(
          Effect.map((listing) => listingOf(query.path, listing)),
          onUnit(params.unitId, query.path),
        ),
      )
      .handle("readFile", ({ params, query }) =>
        call(files.readFile, params.unitId, query.path).pipe(
          Effect.map((read) =>
            HttpApiSchema.withHeaders({
              body: read.content,
              headers: {
                [Wire.FILE_MODE_HEADER]: FileMode.toOctal(read.mode),
                [Wire.FILE_VERSION_HEADER]: read.version,
                ...(read.secret ? { [Wire.FILE_SECRET_HEADER]: "rendered" as const } : {}),
              },
            }),
          ),
          onUnit(params.unitId, query.path),
        ),
      )
      .handle("downloadFile", ({ headers, params, query }) =>
        call((principal) =>
          Effect.flatMap(files.download(principal, params.unitId, query.path), (download) =>
            rangedOf(download, rangeOf(headers), "application/octet-stream", {
              "content-disposition": disposition("attachment", query.path),
            }),
          ),
        ).pipe(onUnit(params.unitId, query.path)),
      )
      .handle("searchFile", ({ params, query }) =>
        call((principal) =>
          Effect.gen(function* () {
            const download = yield* files.download(principal, params.unitId, query.path);
            const result = yield* TextSearch.search(download.content(), {
              query: query.query,
              caseSensitive: query.caseSensitive === true,
              limit: query.limit ?? Wire.SEARCH_DEFAULT_LIMIT,
            }).pipe(
              Effect.catchTags({ FileUnreadable: (unread) => refused(query.path, unread.reason) }),
            );
            if (result._tag === "binary") {
              return yield* refused(query.path, "not a text file: it holds binary data");
            }
            return HttpApiSchema.withHeaders({
              body: { size: download.bytes, matches: result.matches, truncated: result.truncated },
              headers: download.secret ? { [Wire.FILE_SECRET_HEADER]: "rendered" as const } : {},
            });
          }),
        ).pipe(onUnit(params.unitId, query.path)),
      )
      .handle("previewFile", ({ headers, params, query }) =>
        call((principal) =>
          Effect.flatMap(files.download(principal, params.unitId, query.path), (download) =>
            mediaOf(query.path, rangeOf(headers), download),
          ),
        ).pipe(onUnit(params.unitId, query.path)),
      )
      .handle("writeFile", ({ headers, params, payload, query }) =>
        call((principal) =>
          Effect.flatMap(
            baseOf(query.path, query.createOnly === true, headers["if-match"]),
            (base) =>
              Effect.as(files.writeFile(principal, params.unitId, query.path, payload, base), {
                version: versionOf(payload),
              }),
          ),
        ).pipe(onUnit(params.unitId, query.path)),
      )
      .handle("makeDirectory", ({ params, payload }) =>
        call(files.mkdir, params.unitId, payload.path).pipe(onUnit(params.unitId, payload.path)),
      )
      .handle("renameFile", ({ params, payload }) =>
        asCaller((principal) =>
          inWorker(
            principal,
            params.unitId,
            files.rename(principal, params.unitId, payload.from, payload.to),
          ).pipe(onUnit(params.unitId, payload.from, payload.to)),
        ),
      )
      .handle("deleteFile", ({ params, payload }) =>
        asCaller((principal) =>
          inWorker(
            principal,
            params.unitId,
            files.remove(principal, params.unitId, payload.path),
          ).pipe(onUnit(params.unitId, payload.path)),
        ),
      )
      .handle("extractArchive", ({ params, payload }) =>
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
            ),
          ).pipe(onUnit(params.unitId, payload.archive, payload.into)),
        ),
      )
      .handle("compressArchive", ({ params, payload }) =>
        asCaller((principal) =>
          inWorker(
            principal,
            params.unitId,
            files.compressArchive(
              principal,
              params.unitId,
              payload.sources,
              payload.archive,
              payload.replace,
            ),
          ).pipe(onUnit(params.unitId, ...payload.sources, payload.archive)),
        ),
      )
      .handle("createUpload", ({ params, payload }) =>
        call((principal) =>
          Effect.map(
            files.createUpload(
              principal,
              params.unitId,
              payload.path,
              payload.totalBytes,
              payload.ifMatch === null ? { createOnly: true } : { ifMatch: payload.ifMatch },
            ),
            uploadOf,
          ),
        ).pipe(onUnit(params.unitId, payload.path)),
      )
      .handle("appendUploadChunk", ({ params, payload, query }) =>
        call((principal) =>
          Effect.map(
            files.appendChunk(principal, params.uploadId, query.offset, payload),
            uploadOf,
          ),
        ).pipe(concealed(params.uploadId)),
      )
      .handle("completeUpload", ({ params }) =>
        call((principal) =>
          Effect.map(files.completeUpload(principal, params.uploadId), accepted),
        ).pipe(concealed(params.uploadId)),
      )
      .handle("abortUpload", ({ params }) =>
        call(files.abortUpload, params.uploadId).pipe(concealed(params.uploadId)),
      );
  }),
);
