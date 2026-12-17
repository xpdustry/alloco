/**
 * Server volume file operations. Only strict UTF-8 with uniform line endings opens in the text
 * editor so saves round-trip byte for byte (preserving BOM and line endings) against the read ETag.
 */
import { queryOptions } from "@tanstack/react-query";

import { api, read, readQuery, readBytes, send, useAction, type Schemas } from "./client.ts";
import { keys } from "./keys.ts";
import { failureOf, followed, operationEnd } from "./operations.ts";
import { isUnanswered, ProblemError } from "./problem.ts";

const OCTETS = { "content-type": "application/octet-stream" };

/** Lists volume mount roots for callers with file read access, even without configuration read. Leading '/' keeps keys distinct from listings. */
export const fileRootsQuery = (unit: string) =>
  readQuery([...keys.fileLists(unit), "roots"], (signal) =>
    api.GET("/v1/units/{unitId}/files/roots", {
      params: { path: { unitId: unit } },
      signal,
    }),
  );

export const filesQuery = (unit: string, path: string) =>
  readQuery(keys.files(unit, path), (signal) =>
    api.GET("/v1/units/{unitId}/files", {
      params: { path: { unitId: unit }, query: { path } },
      signal,
    }),
  );

export interface TextFile {
  readonly kind: "text";
  readonly text: string;
  readonly bom: boolean;
  readonly eol: "\n" | "\r\n";
}

interface OpaqueFile {
  readonly kind: "opaque";
  readonly reason: string;
}

export type FileContent = TextFile | OpaqueFile;

const BOM = "\uFEFF";
/** Preserves any leading BOM so it is retained on save. */
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const opaque = (reason: string): OpaqueFile => ({ kind: "opaque", reason });

const NOT_UTF8 = opaque(
  "This file is not valid UTF-8 text. Editing it here would corrupt its bytes.",
);
const BINARY = opaque("This file contains binary data.");
const MIXED_ENDINGS = opaque(
  "This file uses mixed line endings. Editing it here would alter them.",
);

const decodeStrict = (bytes: ArrayBuffer) => {
  try {
    return strict.decode(bytes);
  } catch {
    return null;
  }
};

/** Textareas normalize all line breaks to \n, so only uniform line endings survive a round trip. */
const splitBom = (decoded: string) =>
  decoded.startsWith(BOM)
    ? { bom: true, body: decoded.slice(BOM.length) }
    : { bom: false, body: decoded };

const textOf = (decoded: string): FileContent => {
  const { bom, body } = splitBom(decoded);
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const text = body.replaceAll("\r\n", "\n");
  if (text.includes("\r") || text.replaceAll("\n", eol) !== body) return MIXED_ENDINGS;
  return { kind: "text", text, bom, eol };
};

const decodeFile = (bytes: ArrayBuffer): FileContent => {
  const decoded = decodeStrict(bytes);
  if (decoded === null) return NOT_UTF8;
  return decoded.includes("\u0000") ? BINARY : textOf(decoded);
};

const contentsOf = (file: TextFile) =>
  `${file.bom ? BOM : ""}${file.text.replaceAll("\n", file.eol)}`;

export const encodeFile = (file: TextFile, text: string) =>
  new TextEncoder().encode(contentsOf({ ...file, text }));

export interface FileRead {
  readonly content: FileContent;
  readonly version: string;
}

const CONTENT_RECHECK_MS = 30_000;

export const fileContentQuery = (unit: string, path: string) =>
  queryOptions({
    queryKey: keys.fileContent(unit, path),
    queryFn: async ({ signal }): Promise<FileRead> => {
      const { data, response } = await readBytes(
        api.GET("/v1/units/{unitId}/files/content", {
          params: { path: { unitId: unit }, query: { path } },
          parseAs: "arrayBuffer",
          signal,
        }),
        () => new ArrayBuffer(0),
      );
      return { content: decodeFile(data), version: headerOf(response, FILE_VERSION) };
    },
    refetchInterval: CONTENT_RECHECK_MS,
  });

/** Same origin, so the session cookie goes along: the browser streams the file to disk itself. */
export const fileDownloadHref = (unit: string, path: string) =>
  `/v1/units/${encodeURIComponent(unit)}/files/download?${new URLSearchParams({ path }).toString()}`;

/** Bytes of a file as one range read returned them. */
export interface FileRange {
  readonly bytes: Uint8Array;
  /** Where they start in the file. */
  readonly start: number;
  /** The file's size when they were read. */
  readonly size: number;
}

/** `from` up to `to` (exclusive), or the file's `last` bytes. */
export type ByteSpan = { readonly from: number; readonly to: number } | { readonly last: number };

const sizeOf = (contentRange: string | null) => {
  const total = Number(contentRange?.split("/")[1]);
  return Number.isSafeInteger(total) ? total : null;
};

/**
 * Reads bytes `from` up to `to` of a streamed body and cancels the rest, holding no more than the
 * span: what a node or proxy that ignored the `Range` sends is the whole file.
 */
const sliceOf = async (body: ReadableStream<Uint8Array> | null, from: number, to: number) => {
  const bytes = new Uint8Array(to - from);
  if (body === null) return { bytes: bytes.subarray(0, 0), read: 0, ended: true };
  let read = 0;
  let kept = 0;
  const reader = body.getReader();
  try {
    while (read < to) {
      const chunk = await reader.read();
      if (chunk.done) return { bytes: bytes.subarray(0, kept), read, ended: true };
      const { value } = chunk;
      const head = Math.max(0, from - read);
      const tail = Math.min(value.length, to - read);
      if (tail > head) {
        bytes.set(value.subarray(head, tail), kept);
        kept += tail - head;
      }
      read += value.length;
    }
    return { bytes, read: to, ended: false };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
};

/** A whole file sent for a range, too long or too vague to cut a span from. */
const rangeIgnored = (status: number) =>
  new ProblemError(
    {
      title: "Could not read part of this file.",
      detail:
        "Something between the browser and the node sent the whole file instead of the part asked for. Download it to read it.",
    },
    status,
  );

/**
 * Reads one span of a file of any size. A span past the end reads nothing, with the file's size.
 * A node that sends the whole file instead is read only up to the span, its size by its length.
 */
export const readFileRange = async (
  unit: string,
  path: string,
  span: ByteSpan,
  signal?: AbortSignal,
): Promise<FileRange> => {
  const range = "last" in span ? `bytes=-${span.last}` : `bytes=${span.from}-${span.to - 1}`;
  const answered = await api
    .GET("/v1/units/{unitId}/files/download", {
      params: { path: { unitId: unit }, query: { path }, header: { range } },
      parseAs: "stream",
      ...(signal === undefined ? {} : { signal }),
    })
    .catch((cause: unknown) => {
      throw cause instanceof DOMException && cause.name === "AbortError"
        ? cause
        : new ProblemError(undefined, 0);
    });
  const { response } = answered;
  if (response.status === 416) {
    const size = sizeOf(response.headers.get("content-range")) ?? 0;
    return { bytes: new Uint8Array(0), start: size, size };
  }
  if (answered.error !== undefined || !response.ok) {
    throw new ProblemError(answered.error, response.status, response.headers.get("x-request-id"));
  }
  const body = answered.data ?? null;
  return (await rangeOf(response, body)) ?? cutFromWhole(response, body, span);
};

/** The bytes of a `206`, where its `Content-Range` says they are; `null` for any other answer. */
const rangeOf = async (
  response: Response,
  body: ReadableStream<Uint8Array> | null,
): Promise<FileRange | null> => {
  if (response.status !== 206) return null;
  const range = response.headers.get("content-range");
  const start = Number(/^bytes (\d+)-/u.exec(range ?? "")?.[1] ?? Number.NaN);
  const size = sizeOf(range);
  if (!Number.isSafeInteger(start) || size === null) return null;
  return { bytes: new Uint8Array(await new Response(body).arrayBuffer()), start, size };
};

/** `span` of a whole file sent for it: read up to the span only, its size by its length. */
const cutFromWhole = async (
  response: Response,
  body: ReadableStream<Uint8Array> | null,
  span: ByteSpan,
): Promise<FileRange> => {
  const length = Number(response.headers.get("content-length") ?? Number.NaN);
  const known = Number.isSafeInteger(length) ? length : null;
  if ("last" in span && known === null) {
    await body?.cancel().catch(() => undefined);
    throw rangeIgnored(response.status);
  }
  const from = "last" in span ? Math.max(0, (known ?? 0) - span.last) : span.from;
  const to = "last" in span ? (known ?? 0) : span.to;
  const sliced = await sliceOf(body, from, Math.max(from, to));
  const size = known ?? (sliced.ended ? sliced.read : null);
  if (size === null) throw rangeIgnored(response.status);
  return { bytes: sliced.bytes, start: Math.min(from, size), size };
};

/** Matches of a literal text in the whole file, searched on the node. */
export const fileSearchQuery = (
  unit: string,
  path: string,
  query: string,
  caseSensitive: boolean,
  limit: number,
) =>
  queryOptions({
    ...readQuery(keys.fileSearch(unit, path, query, caseSensitive, limit), (signal) =>
      api.GET("/v1/units/{unitId}/files/search", {
        params: {
          path: { unitId: unit },
          query: {
            path,
            query,
            caseSensitive: caseSensitive ? "true" : "false",
            limit: String(limit),
          },
        },
        signal,
      }),
    ),
    // A search reads the whole file: run it when explicitly asked, never silently on focus/reconnect,
    // and never serve stale matches when the user switches queries or searches again.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 0,
  });

/** Same origin, so the session cookie goes along: an `<img>`, `<video>` or `<audio>` reads it whole or by range. */
export const fileMediaHref = (unit: string, path: string) =>
  `/v1/units/${encodeURIComponent(unit)}/files/media?${new URLSearchParams({ path }).toString()}`;

const headerOf = (response: Response, name: string) => {
  const value = response.headers.get(name);
  if (value === null) throw new Error(`Missing expected response header: ${name}.`);
  return value;
};

const FILE_VERSION = "etag";

/** Sends raw bytes via bodySerializer because the generated OpenAPI client types octet-stream bodies as string. */
const raw = (bytes: Blob | Uint8Array<ArrayBuffer>) => ({
  body: "",
  bodySerializer: () => bytes,
  headers: OCTETS,
});

const touched = (unit: string) => [keys.fileLists(unit), keys.fileContents(unit)];

export type SaveBase = { readonly createOnly: true } | { readonly version: string };

export const ANY_VERSION: SaveBase = { version: "*" };

/** Returns true when the node refused to read the file as text (too large or non-regular), leaving '*' as the only overwrite base. */
export const unreadable = (error: unknown) =>
  error instanceof ProblemError && error.code === "path_refused";

export const alreadyExists = (error: unknown) =>
  error instanceof ProblemError && error.code === "already_exists";

export const replacedEntries = (error: unknown): number | null =>
  alreadyExists(error) &&
  error instanceof ProblemError &&
  "entries" in error.problem &&
  typeof error.problem.entries === "number"
    ? error.problem.entries
    : null;

export const useWriteFile = (unit: string) =>
  useAction(
    ({
      path,
      content,
      base,
    }: {
      readonly path: string;
      readonly content: Uint8Array<ArrayBuffer>;
      readonly base: SaveBase;
    }) =>
      send(
        api.PUT("/v1/units/{unitId}/files/content", {
          params: {
            path: { unitId: unit },
            query: "createOnly" in base ? { path, createOnly: "true" } : { path },
            header: "version" in base ? { "if-match": base.version } : {},
          },
          ...raw(content),
        }),
      ),
    {
      inline: true,
      success: "File saved",
      invalidates: () => touched(unit),
    },
  );

export const useMakeDirectory = (unit: string) =>
  useAction(
    (path: string) =>
      send(
        api.POST("/v1/units/{unitId}/files/mkdir", {
          params: { path: { unitId: unit } },
          body: { path },
        }),
      ),
    {
      inline: true,
      success: "Folder created",
      invalidates: () => touched(unit),
    },
  );

const deleted = (unit: string, path: string) =>
  followed(
    read(
      api.POST("/v1/units/{unitId}/files/delete", {
        params: { path: { unitId: unit } },
        body: { path },
      }),
    ),
  );

export const useDeleteFile = (unit: string) =>
  useAction((path: string) => deleted(unit, path), {
    inline: true,
    success: "Deleted",
    invalidates: () => touched(unit),
  });

export interface PathFailure {
  readonly path: string;
  /** null when it was never tried, after a failure that would have met every path alike. */
  readonly error: unknown;
}

/** The person has this path open: moving it would strand the editor, unsaved text and all. */
class PathOpen extends Error {
  constructor() {
    super("it is open here. Close it first.");
    this.name = "PathOpen";
  }
}

/**
 * A refusal about one path (403: a managed file); anything else (volume busy, node away) would meet
 * the next one too.
 */
const aboutPath = (error: unknown, path: string) =>
  error instanceof PathOpen ||
  (error instanceof ProblemError &&
    ([403, 409, 422].includes(error.status) || isGone(error, path)) &&
    !error.type.endsWith("/busy"));

/** `path` itself is not there, rather than the server or the operation changing it. */
const isGone = (error: unknown, path: string) =>
  error instanceof ProblemError &&
  error.status === 404 &&
  "id" in error.problem &&
  error.problem.id === path;

/**
 * Changes one path at a time, as the node holds the volume's lock for each. Resolves with what was
 * not done, so the folders are listed again even when only some were.
 */
const oneByOne = async <A>(
  items: ReadonlyArray<A>,
  pathOf: (item: A) => string,
  change: (item: A) => Promise<unknown>,
  onProgress: (done: number) => void,
): Promise<ReadonlyArray<PathFailure>> => {
  const failures: Array<PathFailure> = [];
  for (const [index, item] of items.entries()) {
    const path = pathOf(item);
    onProgress(index);
    try {
      await change(item);
    } catch (error) {
      failures.push({ path, error });
      if (!aboutPath(error, path)) {
        const untried = items.slice(index + 1);
        return [...failures, ...untried.map((each) => ({ path: pathOf(each), error: null }))];
      }
    }
  }
  return failures;
};

export const useDeleteFiles = (unit: string) =>
  useAction(
    async ({
      paths,
      onProgress,
    }: {
      readonly paths: ReadonlyArray<string>;
      readonly onProgress: (done: number) => void;
    }) => {
      const failures = await oneByOne(
        paths,
        (path) => path,
        (path) => deleted(unit, path),
        onProgress,
      );
      return failures.filter(({ path, error }) => !isGone(error, path));
    },
    { inline: true, invalidates: () => touched(unit) },
  );

/** Returns true when volume permissions blocked deletion (the worker runs as the volume owner, never root). */
export const blockedByModes = (error: unknown) =>
  error instanceof ProblemError &&
  error.code === "files_command_failed" &&
  /Permission denied|Operation not permitted/u.test(error.detail ?? "");

const renamed = (unit: string, rename: Schemas["FileRename"]) =>
  followed(
    read(
      api.POST("/v1/units/{unitId}/files/rename", {
        params: { path: { unitId: unit } },
        body: rename,
      }),
    ),
  );

export const useRenameFile = (unit: string) =>
  useAction((rename: Schemas["FileRename"]) => renamed(unit, rename), {
    inline: true,
    success: "Renamed",
    invalidates: () => touched(unit),
  });

/** Failures name the path each was to move from. `isOpen` is asked just before each one moves. */
export const useMoveFiles = (unit: string) =>
  useAction(
    ({
      moves,
      isOpen,
      onProgress,
    }: {
      readonly moves: ReadonlyArray<Schemas["FileRename"]>;
      readonly isOpen: (path: string) => boolean;
      readonly onProgress: (done: number) => void;
    }) =>
      oneByOne(
        moves,
        (move) => move.from,
        async (move) => {
          if (isOpen(move.from)) throw new PathOpen();
          await renamed(unit, move);
        },
        onProgress,
      ),
    { inline: true, invalidates: () => touched(unit) },
  );

const unfollowed = new WeakSet<object>();

const lost = (error: unknown): never => {
  if (typeof error === "object" && error !== null) unfollowed.add(error);
  throw error;
};

/** True for a failure to follow what the node had, or may have, accepted: it may land all the same. */
export const landingUnknown = (error: unknown) =>
  typeof error === "object" && error !== null && unfollowed.has(error);

/**
 * Sends `file` in chunks, then follows the landing the node accepted. Aborts the upload on any
 * failure before that, and after it only once its operation ended refused.
 */
export const uploadFile = async (
  unit: string,
  path: string,
  file: File,
  base: SaveBase,
  onProgress: (sent: number) => void,
  onLanding: () => void,
) => {
  const created = await read(
    api.POST("/v1/units/{unitId}/uploads", {
      params: { path: { unitId: unit } },
      body: {
        path,
        totalBytes: file.size,
        ifMatch: "createOnly" in base ? null : base.version,
      },
    }),
  );
  if ("status" in created) return created;
  const abort = () =>
    api
      .DELETE("/v1/uploads/{uploadId}", { params: { path: { uploadId: created.id } } })
      .catch(() => undefined);
  let accepted;
  try {
    let offset = created.offset;
    while (offset < file.size) {
      const chunk = file.slice(offset, offset + created.chunkBytes);
      await send(
        api.PUT("/v1/uploads/{uploadId}/chunks", {
          params: {
            path: { uploadId: created.id },
            query: { offset: String(offset) },
          },
          ...raw(chunk),
        }),
      );
      offset += chunk.size;
      onProgress(offset);
    }
    onLanding();
    accepted = await read(
      api.POST("/v1/uploads/{uploadId}/complete", {
        params: { path: { uploadId: created.id } },
      }),
    );
  } catch (error) {
    await abort();
    throw error;
  }
  // Once accepted, the node owns the upload until its operation ends: a failed read of that
  // operation says nothing about the upload, and the node refuses to abort it meanwhile.
  const operation = await operationEnd(accepted.operationId).catch(lost);
  if (operation === undefined || operation.state === "done") return accepted;
  // A refused landing (changed file, full volume) would hold its whole size against the volume.
  if (operation.finishedAt !== null) await abort();
  throw failureOf(operation);
};

export const useUpload = (unit: string) =>
  useAction(
    ({
      path,
      file,
      base,
      onProgress,
      onLanding,
    }: {
      readonly path: string;
      readonly file: File;
      readonly base: SaveBase;
      readonly onProgress: (sent: number) => void;
      /** Every byte is sent; the node now moves the file into place. */
      readonly onLanding: () => void;
    }) => uploadFile(unit, path, file, base, onProgress, onLanding),
    {
      inline: true,
      success: "File uploaded",
      invalidates: () => touched(unit),
    },
  );

/** `inline`: the screen shows every failure itself; otherwise only a refusal over entries there. */
export const useExtractArchive = (unit: string, inline = false) =>
  useAction(
    (extract: Schemas["ArchiveExtract"]) =>
      followed(
        read(
          api.POST("/v1/units/{unitId}/files/extract", {
            params: { path: { unitId: unit } },
            body: extract,
          }),
        ),
      ),
    {
      success: "Archive extracted",
      inline: inline || ((error) => replacedEntries(error) !== null),
      detail: true,
      invalidates: () => touched(unit),
    },
  );

const codeOf = (operation: Schemas["Operation"] | undefined) =>
  operation?.problem != null && "code" in operation.problem ? operation.problem.code : null;

/**
 * Resolves with how it ended, or what it waits on a person for; `onAccepted` names the operation as
 * soon as it can be stopped. What `landingUnknown` knows may still have created the archive.
 */
export const useCompressArchive = (unit: string) =>
  useAction(
    async ({
      onAccepted,
      onProgress,
      ...compress
    }: Schemas["ArchiveCompress"] & {
      readonly onAccepted: (operationId: string) => void;
      readonly onProgress: (progress: Schemas["OperationProgress"]) => void;
    }) => {
      const { operationId } = await read(
        api.POST("/v1/units/{unitId}/files/compress", {
          params: { path: { unitId: unit } },
          body: compress,
        }),
      ).catch((error: unknown) => {
        if (isUnanswered(error)) return lost(error);
        throw error;
      });
      onAccepted(operationId);
      const operation = await operationEnd(operationId, undefined, ({ progress }) => {
        if (progress !== undefined && progress !== null) onProgress(progress);
      }).catch(lost);
      const state = operation?.state ?? "done";
      if (state === "done" || state === "needs_attention") return state;
      if (codeOf(operation) === "compression_stopped") return "stopped" as const;
      const failure =
        operation === undefined
          ? new Error("The operation was not followed.")
          : failureOf(operation);
      if (codeOf(operation) === "compression_unconfirmed") return lost(failure);
      throw failure;
    },
    { inline: true, invalidates: () => touched(unit) },
  );
