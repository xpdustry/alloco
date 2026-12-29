import { HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import { UnitMount } from "./Catalog.ts";
import * as Ids from "./Ids.ts";
import * as Media from "./Media.ts";
import { FilePath, OctalFileMode } from "./Scalars.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export { FilePath };

export const FileRoots = Schema.Struct({ mounts: Schema.Array(UnitMount) }).annotate({
  identifier: "FileRoots",
});
export type FileRoots = typeof FileRoots.Type;

const FileEntryType = Schema.Literals(["file", "directory", "symlink", "other"]).annotate({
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
    "`managed` files are rewritten before every start. `hidden` means unreadable (`size` is 0).",
});
export type FileEntry = typeof FileEntry.Type;

export const FileListing = Schema.Struct({
  path: FilePath,
  entries: Schema.Array(FileEntry),
  truncated: Schema.Boolean,
}).annotate({
  identifier: "FileListing",
});
export type FileListing = typeof FileListing.Type;

export const FILE_MODE_HEADER = "x-alloco-file-mode";

export const FileBytes = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
).annotate({ identifier: "FileBytes" });

export const FILE_VERSION_HEADER = "etag";

export const FileVersion = Schema.String.check(Schema.isMinLength(1)).annotate({
  identifier: "FileVersion",
  description: "`ETag` from read, or `*` to overwrite unconditionally.",
});

export const FileSaved = Schema.Struct({ version: FileVersion }).annotate({
  identifier: "FileSaved",
});
export type FileSaved = typeof FileSaved.Type;

const downloadBody = (status: 200 | 206) =>
  Schema.Uint8Array.pipe(
    HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
    HttpApiSchema.status(status),
  ).annotate({
    description:
      status === 200
        ? "File stream (`Content-Disposition`, `Content-Length`). `x-alloco-file-secret: rendered` marks a rendered secret. Full file when `Range` is omitted/unsupported or `If-Range` is sent."
        : "Byte range with `Content-Range` (416 if past end).",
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
  description: "Literal single-line text (not a regex).",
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
  description: "1-based `line`, byte `offset`, UTF-16 `from`/`to` within `text`.",
});
export type FileSearchMatch = typeof FileSearchMatch.Type;

export const FileSearch = Schema.Struct({
  size: Count,
  matches: Schema.Array(FileSearchMatch),
  truncated: Schema.Boolean,
}).annotate({
  identifier: "FileSearch",
  description: "Matches in file order; `truncated` if stopped at `limit`.",
});
export type FileSearch = typeof FileSearch.Type;

const mediaBody = (contentType: string, status: 200 | 206) =>
  Schema.Uint8Array.pipe(
    HttpApiSchema.asUint8Array({ contentType }),
    HttpApiSchema.status(status),
  ).annotate({
    description:
      status === 200
        ? "Inline media typed by extension (`Content-Security-Policy: sandbox`). Full file when `Range` is omitted/unsupported or `If-Range` is sent."
        : "Byte range with `Content-Range` (416 if past end).",
  });

export const FileMedia = [
  ...Media.CONTENT_TYPES.map((contentType) => mediaBody(contentType, 200)),
  ...Media.CONTENT_TYPES.map((contentType) => mediaBody(contentType, 206)),
] as const;

export const FILE_SECRET_HEADER = "x-alloco-file-secret";

const SecretHeader = {
  [FILE_SECRET_HEADER]: Schema.optionalKey(Schema.Literal("rendered")).annotate({
    description: "`rendered` if this managed file may contain a rendered secret.",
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

export const FileRename = Schema.Struct({ from: FilePath, to: FilePath }).annotate({
  identifier: "FileRename",
  description: "Fails with `already_exists` if `to` exists.",
});
export type FileRename = typeof FileRename.Type;

export const ArchiveExtract = Schema.Struct({
  archive: FilePath,
  into: FilePath,
  replace: Schema.Boolean,
}).annotate({
  identifier: "ArchiveExtract",
  description:
    "Extracts tar (plain/gz/xz/zst/bz2) or zip into `into`. Existing items fail with `already_exists` unless `replace` is true; directories merge.",
});
export type ArchiveExtract = typeof ArchiveExtract.Type;

const COMPRESS_SOURCES_LIMIT = 1000;

export const ArchiveCompress = Schema.Struct({
  sources: Schema.Array(FilePath)
    .check(Schema.isMinLength(1), Schema.isMaxLength(COMPRESS_SOURCES_LIMIT))
    .annotate({
      description: "Files and directories in one parent directory.",
    }),
  archive: FilePath,
  replace: Schema.Boolean,
}).annotate({
  identifier: "ArchiveCompress",
  description:
    "Format from extension: `.tar.gz`/`.tgz`, `.tar.xz`/`.txz`, `.tar.zst`/`.tzst`, `.zip`, or `.tar` (no `.tar.bz2`). Fails with `already_exists` unless `replace` is true.",
});
export type ArchiveCompress = typeof ArchiveCompress.Type;

export const UploadCreate = Schema.Struct({
  path: FilePath,
  totalBytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  ifMatch: Schema.NullOr(FileVersion),
}).annotate({
  identifier: "UploadCreate",
  description:
    "`ifMatch`: `null` requires a new path, a version requires matching `ETag`, `*` overwrites.",
});

export const Upload = Schema.Struct({
  id: Ids.UploadId,
  path: FilePath,
  offset: Count,
  totalBytes: Count,
  chunkBytes: Count,
  expiresAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Upload",
  description: "Send chunks of `chunkBytes` from `offset`, then complete before `expiresAt`.",
});
export type Upload = typeof Upload.Type;
