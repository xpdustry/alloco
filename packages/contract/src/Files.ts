import { HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import { UnitMount } from "./Catalog.ts";
import * as Ids from "./Ids.ts";
import { FilePath, OctalFileMode } from "./Scalars.ts";

const ARCHIVE_WRITTEN = [
  ["tar.gz", [".tar.gz", ".tgz"]],
  ["tar.xz", [".tar.xz", ".txz"]],
  ["tar.zst", [".tar.zst", ".tzst"]],
  ["zip", [".zip"]],
  ["tar", [".tar"]],
] as const;

const ARCHIVE_READ_ONLY = [".tar.bz2", ".tbz2"] as const;

const endsWithAny = (name: string, suffixes: ReadonlyArray<string>) => {
  const lower = name.toLowerCase();
  return suffixes.some((suffix) => lower.endsWith(suffix));
};

const archiveFormatOf = (name: string): Archives.Format | undefined =>
  ARCHIVE_WRITTEN.find(([, suffixes]) => endsWithAny(name, suffixes))?.[0];

export namespace Archives {
  export type Format = (typeof ARCHIVE_WRITTEN)[number][0];
}

/** Archive formats supported by Files, and how large an archive of a volume may be. */
export const Archives = {
  SUFFIXES: ARCHIVE_WRITTEN.map(([, suffixes]) => suffixes[0]),
  formatOf: archiveFormatOf,
  isArchive: (name: string) =>
    archiveFormatOf(name) !== undefined || endsWithAny(name, ARCHIVE_READ_ONLY),
  archiveRoomOf: (roomBytes: number) =>
    roomBytes + Math.max(1024 * 1024, Math.ceil(roomBytes / 16)),
};

export namespace Media {
  export type Kind = "image" | "video" | "audio";

  export interface Media {
    readonly kind: Kind;
    readonly contentType: string;
  }
}

const MEDIA_TYPES: ReadonlyArray<readonly [Media.Kind, string, string]> = [
  ["image", "png", "image/png"],
  ["image", "jpg", "image/jpeg"],
  ["image", "jpeg", "image/jpeg"],
  ["image", "gif", "image/gif"],
  ["image", "webp", "image/webp"],
  ["image", "avif", "image/avif"],
  ["image", "bmp", "image/bmp"],
  ["image", "ico", "image/x-icon"],
  ["image", "svg", "image/svg+xml"],
  ["video", "mp4", "video/mp4"],
  ["video", "m4v", "video/mp4"],
  ["video", "webm", "video/webm"],
  ["video", "ogv", "video/ogg"],
  ["audio", "mp3", "audio/mpeg"],
  ["audio", "ogg", "audio/ogg"],
  ["audio", "oga", "audio/ogg"],
  ["audio", "opus", "audio/ogg"],
  ["audio", "wav", "audio/wav"],
  ["audio", "flac", "audio/flac"],
  ["audio", "m4a", "audio/mp4"],
  ["audio", "aac", "audio/aac"],
];

const MEDIA_BY_EXTENSION: ReadonlyMap<string, Media.Media> = new Map(
  MEDIA_TYPES.map(([kind, extension, contentType]) => [extension, { kind, contentType }] as const),
);

const MEDIA_CONTENT_TYPES: ReadonlyArray<string> = [
  ...new Set(MEDIA_TYPES.map(([, , contentType]) => contentType)),
];

/** Files a browser shows inline, by extension. */
export const Media = {
  of: (path: string): Media.Media | undefined => {
    const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
    const dot = name.lastIndexOf(".");
    return dot <= 0 ? undefined : MEDIA_BY_EXTENSION.get(name.slice(dot + 1));
  },
  CONTENT_TYPES: MEDIA_CONTENT_TYPES,
};

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export { FilePath };

export const FileRoots = Schema.Struct({ mounts: Schema.Array(UnitMount) }).annotate({
  identifier: "FileRoots",
  description: "Mounted volume roots accessible for file operations on this unit.",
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
  description:
    "`truncated` is true when the directory contains more entries than returned in one listing.",
});
export type FileListing = typeof FileListing.Type;

export const FILE_MODE_HEADER = "x-alloco-file-mode";

export const FileBytes = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
).annotate({ identifier: "FileBytes" });

export const FILE_VERSION_HEADER = "etag";

export const FileVersion = Schema.String.check(Schema.isMinLength(1)).annotate({
  identifier: "FileVersion",
  description:
    "File version from a read response's `ETag` header, or `*` to overwrite unconditionally.",
});

export const FileSaved = Schema.Struct({ version: FileVersion }).annotate({
  identifier: "FileSaved",
  description: "Updated file version to send in `If-Match` on subsequent saves.",
});
export type FileSaved = typeof FileSaved.Type;

const downloadBody = (status: 200 | 206) =>
  Schema.Uint8Array.pipe(
    HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
    HttpApiSchema.status(status),
  ).annotate({
    description:
      status === 200
        ? "File streamed as an attachment (`Content-Disposition` carries the filename). `Content-Length` reflects the size when the download began; the stream ends early if the file shrinks or is removed mid-download. `x-alloco-file-secret: rendered` marks a managed file containing a rendered secret. Sends the full file when `Range` is omitted or unsupported, or when `If-Range` is sent."
        : "Requested byte range (`bytes=a-b`, `a-`, or `-n`) with `Content-Range` specifying its position. Ranges starting past the end of the file return `416` with `Content-Range: bytes */size`.",
  });

export const FileDownload = [downloadBody(200), downloadBody(206)] as const;

export const SEARCH_LIMIT = 500;
export const SEARCH_DEFAULT_LIMIT = 200;

export const SearchText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1024),
  Schema.isPattern(/^[^\r\n]*$/u),
).annotate({
  identifier: "SearchText",
  description:
    "Literal single-line substring to search for. Characters like `.` and `*` are matched literally, not as patterns.",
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
    "Single search match with 1-based `line` number and byte `offset`. `text` contains the matching line or a window around the match (`clippedBefore`/`clippedAfter` indicate truncation). `from` and `to` are UTF-16 code unit offsets within `text`.",
});
export type FileSearchMatch = typeof FileSearchMatch.Type;

export const FileSearch = Schema.Struct({
  size: Count,
  matches: Schema.Array(FileSearchMatch),
  truncated: Schema.Boolean,
}).annotate({
  identifier: "FileSearch",
  description:
    "Literal substring matches in file order. `size` is the file size when the search started; bytes appended later are not searched. `truncated` is true if the search stopped at `limit` matches. Case-insensitive matching folds Unicode characters whose UTF-8 byte length stays unchanged (including all ASCII letters); characters whose length changes (`İ`, `ẞ`, Kelvin sign) match only themselves.",
});
export type FileSearch = typeof FileSearch.Type;

const mediaBody = (contentType: string, status: 200 | 206) =>
  Schema.Uint8Array.pipe(
    HttpApiSchema.asUint8Array({ contentType }),
    HttpApiSchema.status(status),
  ).annotate({
    description:
      status === 200
        ? "Inline media file typed by extension (`png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `bmp`, `ico`, `svg`, `mp4`, `m4v`, `webm`, `ogv`, `mp3`, `ogg`, `oga`, `opus`, `wav`, `flac`, `m4a`, `aac`). Unsupported extensions return `path_refused`. Served with `Content-Security-Policy: sandbox` so SVGs cannot run scripts. Sends the full file when `Range` is omitted or unsupported, or when `If-Range` is sent."
        : "Requested byte range (`bytes=a-b`, `a-`, or `-n`) with `Content-Range` specifying its position. Ranges starting past the end of the file return `416` with `Content-Range: bytes */size`.",
  });

export const FileMedia = [
  ...Media.CONTENT_TYPES.map((contentType) => mediaBody(contentType, 200)),
  ...Media.CONTENT_TYPES.map((contentType) => mediaBody(contentType, 206)),
] as const;

export const FILE_SECRET_HEADER = "x-alloco-file-secret";

const SecretHeader = {
  [FILE_SECRET_HEADER]: Schema.optionalKey(Schema.Literal("rendered")).annotate({
    description:
      "`rendered` indicates this managed file on disk may contain a rendered secret value.",
  }),
};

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
  description: "Renames a file or directory. Fails with `already_exists` if `to` already exists.",
});
export type FileRename = typeof FileRename.Type;

export const ArchiveExtract = Schema.Struct({
  archive: FilePath,
  into: FilePath,
  replace: Schema.Boolean,
}).annotate({
  identifier: "ArchiveExtract",
  description:
    "Extracts a tar (plain, gzip, xz, zstd, or bzip2) or zip archive into a directory. Format is detected from file contents and validated before extraction. Paths outside the destination, FIFOs, and device nodes are rejected. Exceeding the volume cap returns `disk_limit_exceeded`. Existing items return `already_exists` with a count in `entries` unless `replace` is true. Existing directories are merged.",
});
export type ArchiveExtract = typeof ArchiveExtract.Type;

export const COMPRESS_SOURCES_LIMIT = 1000;

export const ArchiveCompress = Schema.Struct({
  sources: Schema.Array(FilePath)
    .check(Schema.isMinLength(1), Schema.isMaxLength(COMPRESS_SOURCES_LIMIT))
    .annotate({
      description:
        "Files and directories within one parent directory to archive under their basenames.",
    }),
  archive: FilePath,
  replace: Schema.Boolean,
}).annotate({
  identifier: "ArchiveCompress",
  description:
    "Compresses files and directories into an archive while the server keeps running. Cancelling the operation removes partial output. The archive extension selects the format: `.tar.gz` (`.tgz`), `.tar.xz` (`.txz`), `.tar.zst` (`.tzst`), `.zip`, or `.tar`. `.tar.bz2` supports extraction only. Returns `already_exists` if `archive` exists unless `replace` is true.",
});
export type ArchiveCompress = typeof ArchiveCompress.Type;

export const UploadCreate = Schema.Struct({
  path: FilePath,
  totalBytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  ifMatch: Schema.NullOr(FileVersion),
}).annotate({
  identifier: "UploadCreate",
  description:
    "Starts a resumable upload. `ifMatch` is checked at start and completion: `null` requires a new path (`already_exists` if present), a version string requires the file to match (`stale_revision` if changed), and `*` overwrites unconditionally.",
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
    "Upload session state. Send chunks of `chunkBytes` starting at `offset` (the final chunk may be shorter), then call complete. Expires at `expiresAt` if no chunks arrive.",
});
export type Upload = typeof Upload.Type;
