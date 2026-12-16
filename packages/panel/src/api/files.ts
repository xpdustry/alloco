/**
 * Server volume file operations. Only strict UTF-8 with uniform line endings opens in the text
 * editor so saves round-trip byte for byte (preserving BOM and line endings) against the read ETag.
 */
import { queryOptions } from "@tanstack/react-query";

import { api, read, readQuery, readBytes, send, useAction, type Schemas } from "./client.ts";
import { keys } from "./keys.ts";
import { failureOf, followed, operationEnd } from "./operations.ts";
import { ProblemError } from "./problem.ts";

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

export const useDeleteFile = (unit: string) =>
  useAction(
    (path: string) =>
      followed(
        read(
          api.POST("/v1/units/{unitId}/files/delete", {
            params: { path: { unitId: unit } },
            body: { path },
          }),
        ),
      ),
    { inline: true, success: "Deleted", invalidates: () => touched(unit) },
  );

/** Returns true when volume permissions blocked deletion (the worker runs as the volume owner, never root). */
export const blockedByModes = (error: unknown) =>
  error instanceof ProblemError &&
  error.code === "files_command_failed" &&
  /Permission denied|Operation not permitted/u.test(error.detail ?? "");

export const useRenameFile = (unit: string) =>
  useAction(
    ({ from, to }: { readonly from: string; readonly to: string }) =>
      followed(
        read(
          api.POST("/v1/units/{unitId}/files/rename", {
            params: { path: { unitId: unit } },
            body: { from, to },
          }),
        ),
      ),
    {
      inline: true,
      success: "Renamed",
      invalidates: () => touched(unit),
    },
  );

const unfollowed = new WeakSet<object>();

/** True for a failure to follow an upload the node had accepted: it may land all the same. */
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
  const operation = await operationEnd(accepted.operationId).catch((error: unknown) => {
    if (typeof error === "object" && error !== null) unfollowed.add(error);
    throw error;
  });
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

export const useCompressArchive = (unit: string) =>
  useAction(
    (compress: Schemas["ArchiveCompress"]) =>
      followed(
        read(
          api.POST("/v1/units/{unitId}/files/compress", {
            params: { path: { unitId: unit } },
            body: compress,
          }),
        ),
      ),
    { inline: true, success: "Archive created", invalidates: () => touched(unit) },
  );
