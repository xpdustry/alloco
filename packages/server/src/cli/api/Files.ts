import { Api, type Backups, type Errors, Files, Ids } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import * as FileSystem from "effect/FileSystem";
import { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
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

const showListing = Render.answer(Files.FileListing, (listing) => [
  ...Render.table(
    ["NAME", "TYPE", "SIZE", "MODE", "MODIFIED"],
    Arr.map(listing.entries, (entry) => [
      entry.name,
      entry.type,
      entry.type === "directory" ? "-" : Bytes.format(entry.size),
      String(entry.mode),
      Render.when(entry.modifiedAt),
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
      yield* Console.log(text.content);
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
          query: { path: at },
          responseMode: "response-only",
        }),
      );
      if (response.status < 200 || response.status >= 300) {
        yield* Calls.call(decodeDownload(response));
        return yield* stop(EXIT.failed, `error: node answered HTTP ${response.status}`);
      }
      const bytes = yield* Transfers.save(response, out, at);
      if (out === Input.STDIN) return;
      yield* Render.done(`wrote ${Bytes.format(bytes)} to ${out}`, { path: at, out, bytes });
    }),
).pipe(Command.withDescription("Download a file of any size from a unit's volumes, streamed"));

const encoder = new TextEncoder();

const NEW = "new";

const version = Flag.String("version").pipe(
  Flag.withDescription(
    "Replace the file only while it is at this version, as `file read` printed it; `*` replaces whatever is there, `new` only creates",
  ),
);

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
      Flag.withDescription("Local file to upload"),
      Flag.optional,
    ),
    version,
    approval: Calls.approval,
  },
  ({ unit, path: at, content, from, version: base, approval }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      if (Option.isSome(content) === Option.isSome(from)) {
        return yield* usage("pass exactly one of --content or --from");
      }
      const bytes = Option.isSome(from)
        ? yield* fs.readFile(from.value)
        : encoder.encode(Option.getOrElse(content, () => ""));
      yield* Calls.send(approval, (api, headers) =>
        api.files.writeFile({
          params: { unitId: unit },
          ...(base === NEW
            ? { query: { path: at, createOnly: true }, headers }
            : { query: { path: at }, headers: { ...headers, "if-match": base } }),
          payload: bytes,
        }),
      );
      yield* Render.done(`wrote ${Bytes.format(bytes.length)} to ${at}`, {
        path: at,
        bytes: bytes.length,
      });
    }),
).pipe(Command.withDescription("Write or overwrite a file in a unit's volumes"));

/** Sends a change the node does as an operation and waits for it to end. */
const settled = <E, R>(
  approval: Option.Option<Ids.RequestId>,
  request: (
    api: Client.V1,
    headers: Calls.Approved,
  ) => Effect.Effect<Backups.OperationAccepted | Errors.ApprovalPending, E, R>,
) =>
  Effect.flatMap(Client.connect, (api) =>
    Effect.flatMap(Calls.sendOn(api, approval, request), (accepted) =>
      Calls.awaitOperation(api, accepted.operationId),
    ),
  );

const fileMkdir = Command.make(
  "mkdir",
  { unit: Args.unit, path, approval: Calls.approval },
  ({ unit, path: at, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.files.makeDirectory({ params: { unitId: unit }, headers, payload: { path: at } }),
    ).pipe(Effect.andThen(Render.done(`created ${at}`, { path: at }))),
).pipe(Command.withDescription("Create a directory"));

const fileDelete = Command.make(
  "delete",
  { unit: Args.unit, path, approval: Calls.approval },
  ({ unit, path: at, approval }) =>
    settled(approval, (api, headers) =>
      api.files.deleteFile({ params: { unitId: unit }, headers, payload: { path: at } }),
    ).pipe(Effect.andThen(Render.done(`deleted ${at}`, { path: at }))),
).pipe(Command.withDescription("Delete a file or directory, waiting until it is gone"));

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
    approval: Calls.approval,
  },
  ({ unit, from, to, approval }) =>
    settled(approval, (api, headers) =>
      api.files.renameFile({ params: { unitId: unit }, headers, payload: { from, to } }),
    ).pipe(Effect.andThen(Render.done(`moved ${from} to ${to}`, { from, to }))),
).pipe(Command.withDescription("Rename or move a file or directory"));

const fileExtract = Command.make(
  "extract",
  {
    unit: Args.unit,
    archive: pathArgument("archive", "Archive to extract: tar (plain, gz, xz, zst, bz2) or zip"),
    into: pathArgument("into", "Directory to extract into"),
    replace: replace("existing files (directories are merged either way)"),
    approval: Calls.approval,
  },
  ({ unit, archive, into, replace: replaced, approval }) =>
    settled(approval, (api, headers) =>
      api.files.extractArchive({
        params: { unitId: unit },
        headers,
        payload: { archive, into, replace: replaced },
      }),
    ).pipe(Effect.andThen(Render.done(`extracted ${archive} into ${into}`, { archive, into }))),
).pipe(Command.withDescription("Extract an archive inside a unit's volumes"));

const fileCompress = Command.make(
  "compress",
  {
    unit: Args.unit,
    source: pathArgument("source", "File or directory to compress"),
    archive: pathArgument(
      "archive",
      "Archive to write; its extension picks the format: .tar.gz, .tar.xz, .tar.zst, .zip, or .tar",
    ),
    replace: replace("an existing archive"),
    approval: Calls.approval,
  },
  ({ unit, source, archive, replace: replaced, approval }) =>
    settled(approval, (api, headers) =>
      api.files.compressArchive({
        params: { unitId: unit },
        headers,
        payload: { source, archive, replace: replaced },
      }),
    ).pipe(
      Effect.andThen(Render.done(`compressed ${source} into ${archive}`, { source, archive })),
    ),
).pipe(Command.withDescription("Compress a file or directory inside a unit's volumes"));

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
  approval: Option.Option<Ids.RequestId>,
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
  const started = yield* Calls.sendOn(api, approval, (client, headers) =>
    client.files.createUpload({
      params: { unitId: unit },
      headers,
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
      const progressed = yield* Calls.sendOn(api, Option.none(), (client, headers) =>
        client.files.appendUploadChunk({ params, query: { offset }, headers, payload: chunk }),
      );
      offset = progressed.offset;
    }
    return yield* Calls.sendOn(api, Option.none(), (client, headers) =>
      client.files.completeUpload({ params, headers }),
    );
  });
  const abort = Effect.ignore(api.files.abortUpload({ params, headers: {} }));
  const accepted = yield* send.pipe(Effect.onError(() => abort));
  // Accepted, the node owns the upload until its operation ends: neither a failed read of it nor
  // Ctrl-C says anything about the upload. Refused, it would hold its size against the volume.
  const operation = yield* Calls.operationEnd(api, accepted.operationId);
  if (operation.finishedAt !== null && operation.state !== "done") yield* abort;
  yield* Calls.ended(operation);
  yield* Render.done(`uploaded ${Bytes.format(totalBytes)} to ${at}`, {
    path: at,
    bytes: totalBytes,
  });
});

const fileUpload = Command.make(
  "upload",
  {
    unit: Args.unit,
    path,
    local: Argument.String("local").pipe(Argument.withDescription("Local file to upload")),
    version,
    approval: Calls.approval,
  },
  ({ unit, path: at, local, version: base, approval }) => upload(unit, at, local, base, approval),
).pipe(Command.withDescription("Upload a local file of any size, one chunk at a time"));

export const file = Command.make("file").pipe(
  Command.withDescription("Read and edit files inside a unit's volumes"),
  Command.withSubcommands([
    fileRoots,
    fileList,
    fileRead,
    fileDownload,
    fileWrite,
    fileUpload,
    fileMkdir,
    fileDelete,
    fileRename,
    fileExtract,
    fileCompress,
  ]),
);
