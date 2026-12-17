import { Api, Backups, Files, Ids } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import * as FileSystem from "effect/FileSystem";
import { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import { EXIT, stop, usage } from "./Exit.ts";
import * as Input from "./Input.ts";
import * as Render from "./Render.ts";
import * as Settings from "./Settings.ts";
import * as Transfers from "./Transfers.ts";

const path = Args.argument("path", Files.FilePath, "Absolute path inside the unit");

/** `yes` for a file alloco writes before every start, `hidden` for one the caller may not read. */
const managedCell = (entry: Files.FileEntry) =>
  entry.managed === undefined ? "-" : entry.managed === "readable" ? "yes" : "hidden";

const showListing = Render.answer(Files.FileListing, (listing) => [
  ...Render.table(
    ["NAME", "TYPE", "SIZE", "MODE", "MODIFIED", "MANAGED"],
    Arr.map(listing.entries, (entry) => [
      entry.name,
      entry.type,
      entry.type === "directory" ? "-" : Bytes.format(entry.size),
      String(entry.mode),
      Render.when(entry.modifiedAt),
      managedCell(entry),
    ]),
    "(empty)",
  ),
  ...(listing.truncated ? ["(listing truncated; more entries exist)"] : []),
]);

const fileList = Command.make("list", { unit: Args.unit, path }, ({ unit, path: at }) =>
  Calls.read(
    (api) => api.files.listFiles({ params: { unitId: unit }, query: { path: at } }),
    showListing,
  ),
).pipe(Command.withDescription("List directory contents in a unit's volumes"));

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const textOf = (bytes: Uint8Array) => {
  try {
    return { encoding: "utf8", content: decoder.decode(bytes) } as const;
  } catch {
    return { encoding: "base64", content: Base64.encode(bytes) } as const;
  }
};

const fileRead = Command.make(
  "read",
  {
    unit: Args.unit,
    path,
    out: Flag.String("out").pipe(
      Flag.withMetavar("FILE"),
      Flag.withDescription("Write bytes to a local file instead of stdout"),
      Flag.optional,
    ),
  },
  ({ unit, path: at, out }) =>
    Effect.gen(function* () {
      const api = yield* Client.connect;
      const read = yield* Calls.call(
        api.files.readFile({ params: { unitId: unit }, query: { path: at } }),
      );
      const mode = String(read.headers["x-alloco-file-mode"]);
      const version = read.headers.etag;
      if (Option.isSome(out)) {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFile(out.value, read.body);
        return yield* Render.done(
          `wrote ${Bytes.format(read.body.length)} to ${out.value} (version ${version})`,
          { path: at, mode, version, bytes: read.body.length },
        );
      }
      const text = textOf(read.body);
      if (yield* Settings.Json) return yield* Render.json({ path: at, mode, version, ...text });
      if (text.encoding === "base64") {
        return yield* usage(`${at} is binary (not UTF-8); use --out FILE or --json`);
      }
      // A file's text is passed on as it is unless a terminal would be the one to read it.
      const interactive = yield* Render.Interactive;
      yield* interactive ? Render.out(Render.program(text.content)) : Console.log(text.content);
    }),
).pipe(Command.withDescription("Read a file from a unit's volumes"));

const decodeDownload = HttpApiClient.decodeResponse(Api, {
  group: "files",
  endpoint: "downloadFile",
});

const fileDownload = Command.make(
  "download",
  {
    unit: Args.unit,
    path,
    out: Flag.String("out").pipe(
      Flag.withMetavar("FILE"),
      Flag.withDescription("Where to write the file; - writes it to stdout"),
    ),
  },
  ({ unit, path: at, out }) =>
    Effect.gen(function* () {
      const api = yield* Client.connect;
      const response = yield* Calls.call(
        api.files.downloadFile({
          params: { unitId: unit },
          headers: {},
          query: { path: at },
          responseMode: "response-only",
        }),
      );
      yield* Transfers.save(response, out, {
        decode: decodeDownload,
        what: at,
        details: { path: at, out },
      });
    }),
).pipe(Command.withDescription("Download a file of any size from a unit's volumes, streamed"));

const showSearch = Render.answer(Files.FileSearch, (found) => [
  ...Render.table(
    ["LINE", "OFFSET", "TEXT"],
    Arr.map(found.matches, (match) => [
      String(match.line),
      String(match.offset),
      `${match.clippedBefore ? "…" : ""}${match.text}${match.clippedAfter ? "…" : ""}`,
    ]),
    "(no matches)",
  ),
  ...(found.truncated ? ["(more matches follow; raise --limit or narrow the text)"] : []),
]);

const fileSearch = Command.make(
  "search",
  {
    unit: Args.unit,
    path,
    text: Args.argument("text", Files.SearchText, "Literal text to find within a line"),
    caseSensitive: Flag.Boolean("case-sensitive").pipe(
      Flag.withDescription("Match letter case exactly"),
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withDescription(`Most matches to return (up to ${Files.SEARCH_LIMIT})`),
      Flag.mapEffect(
        Args.parse(
          Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Files.SEARCH_LIMIT })),
          "--limit",
        ),
      ),
      Flag.optional,
    ),
  },
  ({ unit, path: at, text, caseSensitive, limit }) =>
    Calls.read(
      (api) =>
        Effect.map(
          api.files.searchFile({
            params: { unitId: unit },
            query: {
              path: at,
              query: text,
              caseSensitive,
              ...(Option.isSome(limit) ? { limit: limit.value } : {}),
            },
          }),
          (searched) => searched.body,
        ),
      showSearch,
    ),
).pipe(
  Command.withDescription(
    "Find a literal text in a file of any size in a unit's volumes, with line numbers",
  ),
);

const encoder = new TextEncoder();

const NEW = "new";

const version = Flag.String("version").pipe(
  Flag.withDescription(
    "Replace the file only while it is at this version, as `file read` printed it; `*` replaces whatever is there, `new` only creates",
  ),
);

/**
 * Whether alloco writes `at` before every start, as its directory's listing says; no when unread.
 * A listing holds the first 1,000 entries of a folder: past them a managed file gets no warning,
 * which is fine for a hint, not worth paging for.
 */
const isManaged = (unitId: Ids.UnitId, at: string) => {
  const slash = at.lastIndexOf("/");
  const directory = slash <= 0 ? "/" : at.slice(0, slash);
  return Client.connect.pipe(
    Effect.flatMap((api) =>
      api.files.listFiles({ params: { unitId }, query: { path: directory } }),
    ),
    Effect.map((listing) =>
      listing.entries.some(
        (entry) => entry.name === at.slice(slash + 1) && entry.managed !== undefined,
      ),
    ),
    Effect.orElseSucceed(() => false),
  );
};

const fileWrite = Command.make(
  "write",
  {
    unit: Args.unit,
    path,
    content: Flag.String("content").pipe(
      Flag.withDescription("Text content to write"),
      Flag.optional,
    ),
    from: Flag.String("from").pipe(
      Flag.withMetavar("FILE"),
      Flag.withDescription("Local file to upload, or - for stdin"),
      Flag.optional,
    ),
    version,
  },
  ({ unit, path: at, content, from, version: base }) =>
    Effect.gen(function* () {
      if (Option.isSome(content) === Option.isSome(from)) {
        return yield* usage("pass exactly one of --content or --from");
      }
      const bytes = Option.isSome(from)
        ? yield* Input.bytes(from.value)
        : encoder.encode(Option.getOrElse(content, () => ""));
      yield* Calls.send((api) =>
        api.files.writeFile({
          params: { unitId: unit },
          ...(base === NEW
            ? { query: { path: at, createOnly: true }, headers: {} }
            : { query: { path: at }, headers: { "if-match": base } }),
          payload: bytes,
        }),
      );
      yield* Render.done(`wrote ${Bytes.format(bytes.length)} to ${at}`, {
        path: at,
        bytes: bytes.length,
      });
      // Under --json the answer is the wire's own: no warning, so nothing to read for one.
      if (!(yield* Settings.Json) && (yield* isManaged(unit, at))) {
        yield* Render.err(
          `warning: alloco writes ${at} from a managed file before every start, which undoes this write; change it with alloco managed-file edit`,
        );
      }
    }),
).pipe(Command.withDescription("Write or overwrite a file in a unit's volumes"));

/** Sends a change the node does as an operation, waits for it, and says `done` once it ended. */
const settled = <E, R>(
  request: (api: Client.V1) => Effect.Effect<Backups.OperationAccepted, E, R>,
  done: string,
) =>
  Effect.flatMap(
    Calls.sendFollowed(request),
    Calls.outcome(Backups.OperationAccepted, ({ operationId }, ended) => [
      ended === null ? Calls.startedLine(operationId) : `${done} (${operationId})`,
    ]),
  );

const fileMkdir = Command.make("mkdir", { unit: Args.unit, path }, ({ unit, path: at }) =>
  Calls.send((api) =>
    api.files.makeDirectory({ params: { unitId: unit }, payload: { path: at } }),
  ).pipe(Effect.andThen(Render.done(`created ${at}`, { path: at }))),
).pipe(Command.withDescription("Create a directory"));

const fileDelete = Command.make("delete", { unit: Args.unit, path }, ({ unit, path: at }) =>
  settled(
    (api) => api.files.deleteFile({ params: { unitId: unit }, payload: { path: at } }),
    `deleted ${at}`,
  ),
).pipe(Command.withDescription("Delete a file or directory"));

const showRoots = Render.answer(Files.FileRoots, (roots) =>
  Render.table(
    ["TARGET", "VOLUME", "ACCESS"],
    Arr.map(roots.mounts, (mount) => [
      mount.target,
      `${mount.volumeName} (${mount.volumeId})`,
      mount.readOnly ? "read-only" : "read-write",
    ]),
  ),
);

const fileRoots = Command.make("roots", { unit: Args.unit }, ({ unit }) =>
  Calls.read((api) => api.files.listFileRoots({ params: { unitId: unit } }), showRoots),
).pipe(Command.withDescription("List the volume mounts every file path lies below"));

const pathArgument = (name: string, description: string) =>
  Args.argument(name, Files.FilePath, description);

const replace = (what: string) =>
  Flag.Boolean("replace").pipe(Flag.withDescription(`Replace ${what}`), Flag.withDefault(false));

const fileRename = Command.make(
  "rename",
  {
    unit: Args.unit,
    from: pathArgument("from", "Path to move"),
    to: pathArgument("to", "New path; never replaces what is there"),
  },
  ({ unit, from, to }) =>
    settled(
      (api) => api.files.renameFile({ params: { unitId: unit }, payload: { from, to } }),
      `moved ${from} to ${to}`,
    ),
).pipe(Command.withDescription("Rename or move a file or directory"));

const fileExtract = Command.make(
  "extract",
  {
    unit: Args.unit,
    archive: pathArgument("archive", "Archive to extract: tar (plain, gz, xz, zst, bz2) or zip"),
    into: pathArgument("into", "Directory to extract into"),
    replace: replace("existing files (directories are merged either way)"),
  },
  ({ unit, archive, into, replace: replaced }) =>
    settled(
      (api) =>
        api.files.extractArchive({
          params: { unitId: unit },
          payload: { archive, into, replace: replaced },
        }),
      `extracted ${archive} into ${into}`,
    ),
).pipe(Command.withDescription("Extract an archive inside a server's volumes"));

const fileCompress = Command.make(
  "compress",
  {
    unit: Args.unit,
    paths: pathArgument(
      "source... archive",
      "Files or directories of one directory, then the archive to write; its extension picks the format: .tar.gz, .tar.xz, .tar.zst, .zip, or .tar",
    ).pipe(Argument.atLeast(2)),
    replace: replace("an existing archive"),
  },
  ({ unit, paths, replace: replaced }) => {
    const sources = paths.slice(0, -1);
    const archive = paths.at(-1) ?? "";
    return settled(
      (api) =>
        api.files.compressArchive({
          params: { unitId: unit },
          payload: { sources, archive, replace: replaced },
        }),
      `compressed ${Arr.join(sources, ", ")} into ${archive}`,
    );
  },
).pipe(
  Command.withDescription(
    "Create an archive from files or directories in a server's volumes, without pausing the server",
  ),
);

/** Exactly `length` bytes of `local` from `offset`, read without holding the rest of the file. */
const chunkOf = Effect.fn("Files.chunkOf")(function* (
  local: string,
  offset: number,
  length: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const parts = yield* Stream.runCollect(fs.stream(local, { offset, bytesToRead: length }));
  const chunk = new Uint8Array(length);
  let filled = 0;
  for (const part of parts) {
    chunk.set(part.subarray(0, length - filled), filled);
    filled += Math.min(part.length, length - filled);
  }
  if (filled !== length) return yield* stop(EXIT.failed, `error: ${local} changed while uploading`);
  return chunk;
});

const upload = Effect.fn("Files.upload")(function* (
  unit: Ids.UnitId,
  at: string,
  local: string,
  base: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs
    .stat(local)
    .pipe(
      Effect.catch((error) => stop(EXIT.failed, `error: cannot read ${local}: ${error.message}`)),
    );
  if (info.type !== "File") return yield* usage(`${local} is not a regular file`);
  const totalBytes = Number(info.size);
  const api = yield* Client.connect;
  const started = yield* Calls.call(
    api.files.createUpload({
      params: { unitId: unit },
      payload: { path: at, totalBytes, ifMatch: base === NEW ? null : base },
    }),
  );
  const params = { uploadId: started.id };
  const send = Effect.gen(function* () {
    let offset = started.offset;
    while (offset < totalBytes) {
      const chunk = yield* chunkOf(
        local,
        offset,
        Math.min(started.chunkBytes, totalBytes - offset),
      );
      const progressed = yield* Calls.call(
        api.files.appendUploadChunk({ params, query: { offset }, payload: chunk }),
      );
      offset = progressed.offset;
    }
    return yield* Calls.call(api.files.completeUpload({ params }));
  });
  const abort = Effect.ignore(api.files.abortUpload({ params }));
  const accepted = yield* send.pipe(Effect.onError(() => abort));
  const show = Calls.outcome(Backups.OperationAccepted, ({ operationId }, ended) => [
    ended === null
      ? `sent ${Bytes.format(totalBytes)} for ${at}; ${Calls.startedLine(operationId)}`
      : `uploaded ${Bytes.format(totalBytes)} to ${at} (${operationId})`,
  ]);
  // Not waited on, an upload whose operation fails is not aborted here: the node forgets it at
  // its `expiresAt`, as one left half-sent.
  if (!(yield* Calls.waiting)) return yield* show({ answer: accepted, operation: null });
  // Accepted, the node owns the upload until its operation ends: neither a failed read of it nor
  // Ctrl-C says anything about the upload. Refused, it would hold its size against the volume.
  const operation = yield* Calls.operationEnd(api, accepted.operationId);
  if (operation.finishedAt !== null && operation.state !== "done") yield* abort;
  yield* Calls.ended(operation);
  yield* show({ answer: accepted, operation });
});

const fileUpload = Command.make(
  "upload",
  {
    unit: Args.unit,
    path,
    local: Argument.String("local").pipe(Argument.withDescription("Local file to upload")),
    version,
  },
  ({ unit, path: at, local, version: base }) => upload(unit, at, local, base),
).pipe(
  Command.withDescription(
    "Upload a local file of any size in chunks and wait for the node to save it",
  ),
);

export const file = Command.make("file").pipe(
  Command.withDescription("Read and edit files inside a unit's volumes"),
  Command.withSubcommands([
    fileRoots,
    fileList,
    fileRead,
    fileDownload,
    fileSearch,
    fileWrite,
    fileUpload,
    fileMkdir,
    fileDelete,
    fileRename,
    fileExtract,
    fileCompress,
  ]),
);
