/**
 * Wire schemas for editing unit volume files and resumable uploads. Paths are absolute,
 * normalized container paths with no `..` segments or symlink traversal.
 */
import { HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import { UnitMount } from "./Catalog.ts";
import * as Ids from "./Ids.ts";
import * as Media from "./pure/Media.ts";
import { OctalFileMode } from "./Scalars.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const FilePath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
).annotate({
  identifier: "FilePath",
  description: "An absolute, normalized path inside the container, below one of its volumes.",
});

export const FileRoots = Schema.Struct({ mounts: Schema.Array(UnitMount) }).annotate({
  identifier: "FileRoots",
  description:
    "The unit's volume mounts, for whoever may read its files: every other path here is below one.",
});
export type FileRoots = typeof FileRoots.Type;

export const FileEntryType = Schema.Literals(["file", "directory", "symlink", "other"]).annotate({
  identifier: "FileEntryType",
});

export const FileEntry = Schema.Struct({
  name: Schema.String,
  type: FileEntryType,
  size: Count,
  modifiedAt: Schema.DateTimeUtcFromString,
  mode: OctalFileMode,
  managed: Schema.optionalKey(Schema.Literals(["readable", "hidden"])),
}).annotate({
  identifier: "FileEntry",
  description:
    "`managed` means alloco writes this file from the server's settings before every start. `hidden` means the caller cannot read it; content requests are denied and `size` is 0. Templates require permission to reveal the server's secrets. Literal files require permission to read its settings.",
});
export type FileEntry = typeof FileEntry.Type;

export const FileListing = Schema.Struct({
  path: FilePath,
  entries: Schema.Array(FileEntry),
  truncated: Schema.Boolean,
}).annotate({
  identifier: "FileListing",
  description: "`truncated`: the directory holds more entries than one listing returns.",
});
export type FileListing = typeof FileListing.Type;

/** Response header carrying a file's permission bits on read. */
export const FILE_MODE_HEADER = "x-alloco-file-mode";

/** Raw file bytes transferred as `application/octet-stream` (never base64 in JSON). */
export const FileBytes = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
).annotate({ identifier: "FileBytes" });

/** Response header carrying a strong ETag of the file's bytes, echoed in `If-Match` on save. */
export const FILE_VERSION_HEADER = "etag";

export const FileVersion = Schema.String.check(Schema.isMinLength(1)).annotate({
  identifier: "FileVersion",
  description:
    "A file's version as its read's `ETag` named it, or `*` to replace whatever is there unseen.",
});

export const FileSaved = Schema.Struct({ version: FileVersion }).annotate({
  identifier: "FileSaved",
  description: "The version the save left the file at: what the next save based on it presents.",
});
export type FileSaved = typeof FileSaved.Type;

const downloadBody = (status: 200 | 206) =>
  Schema.Uint8Array.pipe(
    HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
    HttpApiSchema.status(status),
  ).annotate({
    description:
      status === 200
        ? "A regular file of any size, streamed as an attachment (`Content-Disposition` names it). `Content-Length` is its size when the download began: the stream ends early if the file shrinks or goes meanwhile. `x-alloco-file-secret: rendered` marks a managed file holding a secret, as on a read. Without a `Range`, with one it cannot honour, or with any `If-Range`, the whole file is sent."
        : "The one `Range` asked for (`bytes=a-b`, `a-` or `-n`), its place in the file in `Content-Range`: what a viewer pages through a file too large to read whole. A range starting past the end answers `416` with `Content-Range: bytes */size`.",
  });

/** The whole file (`200`) or a range of it (`206`). */
export const FileDownload = [downloadBody(200), downloadBody(206)] as const;

/** Most matches one search returns. */
export const SEARCH_LIMIT = 500;
export const SEARCH_DEFAULT_LIMIT = 200;

export const SearchText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1024),
  Schema.isPattern(/^[^\r\n]*$/u),
).annotate({
  identifier: "SearchText",
  description:
    "Literal text to find within a line, never a pattern: `.` or `*` match only themselves.",
});

export const FileSearchMatch = Schema.Struct({
  line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  offset: Count,
  text: Schema.String,
  from: Count,
  to: Count,
  clippedBefore: Schema.Boolean,
  clippedAfter: Schema.Boolean,
}).annotate({
  identifier: "FileSearchMatch",
  description:
    "One match: its 1-based `line` and the `offset` of its first byte in the file. `text` is its line, or the part of a long line around it (`clippedBefore` and `clippedAfter` say a side was cut); the match spans `from` to `to` in it, counted in UTF-16 code units.",
});
export type FileSearchMatch = typeof FileSearchMatch.Type;

export const FileSearch = Schema.Struct({
  size: Count,
  matches: Schema.Array(FileSearchMatch),
  truncated: Schema.Boolean,
}).annotate({
  identifier: "FileSearch",
  description:
    "Every match of a literal text in a file, in order, read from disk as it is now. `size` is the file's size when the search began; bytes written after it are not searched. `truncated`: the search stopped at `limit` matches, and there may be more. Case-insensitive searches fold each character of the query and the file alike, to its Unicode lowercase where that keeps its length in UTF-8 (ASCII letters always fold); a character that would change length (`İ`, `ẞ`, the Kelvin sign) matches only itself.",
});
export type FileSearch = typeof FileSearch.Type;

const mediaBody = (contentType: string, status: 200 | 206) =>
  Schema.Uint8Array.pipe(
    HttpApiSchema.asUint8Array({ contentType }),
    HttpApiSchema.status(status),
  ).annotate({
    description:
      status === 200
        ? "An image, video or audio file a browser shows inline, typed by its extension: png, jpg, jpeg, gif, webp, avif, bmp, ico, svg, mp4, m4v, webm, ogv, mp3, ogg, oga, opus, wav, flac, m4a or aac. Any other name is refused (`path_refused`). It is sent with `Content-Security-Policy: sandbox` so an SVG opened on its own runs no script. Without a `Range`, with one it cannot honour, or with any `If-Range`, the whole file is sent."
        : "The one `Range` asked for (`bytes=a-b`, `a-` or `-n`), its place in the file in `Content-Range`. A range starting past the end answers `416` with `Content-Range: bytes */size`.",
  });

/** One body per type the media route sends, the whole file (`200`) or a range of it (`206`). */
export const FileMedia = [
  ...Media.CONTENT_TYPES.map((contentType) => mediaBody(contentType, 200)),
  ...Media.CONTENT_TYPES.map((contentType) => mediaBody(contentType, 206)),
] as const;

/**
 * Response header set on a read or download of a managed file that may hold a secret alloco wrote
 * there: a template's rendering, or one waiting to be written over or blanked. Only a caller
 * allowed to reveal that secret reads the file at all, so it tells no one else anything.
 */
export const FILE_SECRET_HEADER = "x-alloco-file-secret";

const SecretHeader = {
  [FILE_SECRET_HEADER]: Schema.optionalKey(Schema.Literal("rendered")).annotate({
    description:
      "`rendered`: what alloco wrote into this managed file may hold a secret, from a template or not written over yet.",
  }),
};

/** A search, marked as a read is when its file may hold a rendered secret. */
export const FileSearched = HttpApiSchema.WithHeaders(FileSearch, SecretHeader);

export const FileContent = HttpApiSchema.WithHeaders(FileBytes, {
  [FILE_MODE_HEADER]: OctalFileMode,
  [FILE_VERSION_HEADER]: FileVersion,
  ...SecretHeader,
});

export const FileTarget = Schema.Struct({ path: FilePath }).annotate({
  identifier: "FileTarget",
});
export type FileTarget = typeof FileTarget.Type;

export const FileRename = Schema.Struct({ from: FilePath, to: FilePath }).annotate({
  identifier: "FileRename",
  description: "Never replaces what `to` already names.",
});
export type FileRename = typeof FileRename.Type;

export const ArchiveExtract = Schema.Struct({
  archive: FilePath,
  into: FilePath,
  replace: Schema.Boolean,
}).annotate({
  identifier: "ArchiveExtract",
  description:
    "Extracts a tar (plain, gzip, xz, zstd or bzip2) or zip archive into a folder. The format is detected from its contents. Validation covers the full archive before extraction. Paths outside the destination, FIFOs and devices are rejected. Archives exceeding the volume cap return `disk_limit_exceeded`. Existing items return `already_exists` with a count in `entries`, unless `replace` is true. Existing folders are merged in either case.",
});
export type ArchiveExtract = typeof ArchiveExtract.Type;

/** Most files and folders one archive is made of: what a person selects by hand. */
export const COMPRESS_SOURCES_LIMIT = 1000;

export const ArchiveCompress = Schema.Struct({
  sources: Schema.Array(FilePath)
    .check(Schema.isMinLength(1), Schema.isMaxLength(COMPRESS_SOURCES_LIMIT))
    .annotate({ description: "Files and folders of one folder, archived under their own names." }),
  archive: FilePath,
  replace: Schema.Boolean,
}).annotate({
  identifier: "ArchiveCompress",
  description:
    "Compresses files and folders into one archive while the server keeps running. Cancel the operation to stop early: nothing is left behind. The archive extension selects the format: `.tar.gz` (`.tgz`), `.tar.xz` (`.txz`), `.tar.zst` (`.tzst`), `.zip` or `.tar`. `.tar.bz2` supports extraction only. If `archive` already exists, returns `already_exists` unless `replace` is true.",
});
export type ArchiveCompress = typeof ArchiveCompress.Type;

export const UploadCreate = Schema.Struct({
  path: FilePath,
  totalBytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  ifMatch: Schema.NullOr(FileVersion),
}).annotate({
  identifier: "UploadCreate",
  description:
    "Controls replacement, checked when the upload starts and finishes. `null` requires a new path or returns `already_exists`. A version requires the file to be unchanged since that read or returns `stale_revision`. `*` replaces any version.",
});
export type UploadCreate = typeof UploadCreate.Type;

export const Upload = Schema.Struct({
  id: Ids.UploadId,
  path: FilePath,
  offset: Count,
  totalBytes: Count,
  chunkBytes: Count,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Upload",
  description:
    "Send `chunkBytes` at a time at `offset`, the last chunk shorter; then complete. Forgotten at `expiresAt` unless a chunk lands first.",
});
export type Upload = typeof Upload.Type;
