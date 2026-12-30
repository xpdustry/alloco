/** Files too large to hold: written or sent a chunk at a time. */
import { Backups, Bytes, Files, Ids } from "@alloco/contract";
import { Argument, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import * as Input from "./FileInput.ts";
import { unitArgument } from "./UnitCommands.ts";

const pathArgument = Argument.String("path").pipe(
  Argument.withSchema(Files.FilePath),
  Argument.withDescription("Absolute path in the server's container"),
);
const localArgument = Argument.String("file").pipe(Argument.withDescription("Local file"));
const outFlag = Flag.String("out").pipe(
  Flag.withAlias("o"),
  Flag.withMetavar("FILE"),
  Flag.withDescription("Where to write it; - for stdout"),
);

/** Saves what `path` on the node answers to `out`. One cut short leaves no partial file. */
const save = Effect.fn("Transfers.save")(function* (
  path: string,
  query: Readonly<Record<string, string>>,
  out: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const stdio = yield* Stdio.Stdio;
  const request = HttpClientRequest.setUrlParams(HttpClientRequest.get(path), query);
  const response = yield* Client.send(request);
  let bytes = 0;
  const counted = Stream.tap(response.stream, (chunk) =>
    Effect.sync(() => {
      bytes += chunk.length;
    }),
  );
  if (out === Input.STDIN) return yield* Stream.run(counted, stdio.stdout({ endOnDone: false }));
  yield* Stream.run(counted, fs.sink(out)).pipe(
    Effect.onError(() => Effect.ignore(fs.remove(out))),
    Effect.catch((error) =>
      stop(EXIT.failed, `error: the download to ${out} failed: ${error.message}`),
    ),
  );
  yield* Calls.print({ path: out, bytes }, [`wrote ${Bytes.format(bytes)} to ${out}`]);
});

const sizeOf = Effect.fn("Transfers.sizeOf")(function* (local: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* Effect.catch(fs.stat(local), (error) =>
    stop(EXIT.failed, `error: cannot read ${local}: ${error.message}`),
  );
  if (info.type !== "File") return yield* usage(`${local} is not a regular file`);
  return Number(info.size);
});

export const fileDownload = Calls.command(
  "download",
  "Download a file of any size from a server's volumes",
  { unit: unitArgument, path: pathArgument, out: outFlag },
  ({ unit, path, out }) => save(`/api/units/${unit}/files/download`, { path }, out),
);

export const fileRead = Calls.command(
  "read",
  "Print a text file of a server's volumes; its version goes to stderr",
  { unit: unitArgument, path: pathArgument },
  Effect.fn("Files.read")(function* ({ unit, path }) {
    const api = yield* Client.connect;
    const { body, headers } = yield* api.files.readFile({
      params: { unitId: unit },
      query: { path },
    });
    const content = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body),
      catch: () => "binary",
    }).pipe(Effect.catch(() => usage(`${path} is not text; use alloco file download`)));
    const version = headers.etag;
    if (yield* Settings.Json) return yield* Render.json({ path, version, content });
    if (yield* Render.Interactive) yield* Render.out(Render.program(content));
    else yield* Stream.run(Stream.make(body), (yield* Stdio.Stdio).stdout({ endOnDone: false }));
    yield* Render.err(`(version ${version})`);
  }),
);

const NEW = "new";

const versionFlag = Flag.String("version").pipe(
  Flag.withDescription(
    "Replace the file only at this version, as `file read` prints it; `*` replaces any, `new` only creates",
  ),
);

export const fileWrite = Calls.command(
  "write",
  "Write a local file (- for stdin) to a server's volumes",
  { unit: unitArgument, path: pathArgument, file: localArgument, version: versionFlag },
  Effect.fn("Files.write")(function* ({ unit, path, file, version }) {
    const payload = yield* Input.bytes(file);
    const api = yield* Client.connect;
    const written = yield* api.files.writeFile({
      params: { unitId: unit },
      ...(version === NEW
        ? { query: { path, createOnly: true }, headers: {} }
        : { query: { path }, headers: { "if-match": version } }),
      payload,
    });
    yield* Calls.print({ path, bytes: payload.length, ...written });
  }),
);

export const fileUpload = Calls.command(
  "upload",
  "Upload a local file of any size to a server's volumes",
  { unit: unitArgument, path: pathArgument, file: localArgument, version: versionFlag },
  Effect.fn("Files.upload")(function* ({ unit, path, file, version }) {
    const fs = yield* FileSystem.FileSystem;
    const totalBytes = yield* sizeOf(file);
    const api = yield* Client.connect;
    const upload = yield* api.files.createUpload({
      params: { unitId: unit },
      payload: { path, totalBytes, ifMatch: version === NEW ? null : version },
    });
    const params = { uploadId: upload.id };
    const send = Effect.gen(function* () {
      for (let offset = upload.offset; offset < totalBytes;) {
        const bytesToRead = Math.min(upload.chunkBytes, totalBytes - offset);
        const payload = yield* Stream.mkUint8Array(fs.stream(file, { offset, bytesToRead }));
        if (payload.length !== bytesToRead) {
          return yield* stop(EXIT.failed, `error: ${file} changed while uploading`);
        }
        ({ offset } = yield* api.files.appendUploadChunk({ params, query: { offset }, payload }));
      }
      return yield* api.files.completeUpload({ params });
    });
    // Left half-sent, an upload holds its size against the volume until it expires.
    const accepted = yield* Effect.onError(send, () =>
      Effect.ignore(api.files.abortUpload({ params })),
    );
    const operation = yield* Calls.followed(accepted);
    yield* Calls.show({ path, bytes: totalBytes, ...accepted }, operation);
  }),
);

export const backupDownload = Calls.command(
  "download",
  "Download a backup's archive",
  {
    backup: Argument.String("backup").pipe(Argument.withSchema(Ids.BackupId)),
    out: outFlag,
  },
  ({ backup, out }) => save(`/api/backups/${backup}/archive`, {}, out),
);

const volumeArgument = Argument.String("volume").pipe(
  Argument.withSchema(Ids.VolumeId),
  Argument.withDescription("Volume ID (vol_...)"),
);

export const volumeExport = Calls.command(
  "export",
  "Copy a volume's files into an archive and download it",
  { volume: volumeArgument, out: Flag.optional(outFlag) },
  Effect.fn("Volumes.export")(function* ({ volume, out }) {
    const api = yield* Client.connect;
    const accepted = yield* api.backups.backUpVolume({
      params: { volumeId: volume },
      query: { kind: "export" },
    });
    const operation = yield* Calls.followed(accepted);
    if (operation === null) return yield* Calls.show(accepted, operation);
    const to = Option.getOrElse(out, () => `${volume}.tar.zst`);
    yield* save(`/api/backups/${accepted.backupId}/archive`, {}, to);
  }),
);

const decodeBackup = Schema.decodeUnknownEffect(Schema.Struct({ id: Ids.BackupId }));

export const volumeImport = Calls.command(
  "import",
  "Replace a volume's files with an archive's (tar or zip), after a safety backup",
  {
    volume: volumeArgument,
    file: localArgument,
    replace: Flag.Boolean("replace").pipe(
      Flag.withDescription("Required: the files in the volume are deleted"),
      Flag.withDefault(false),
    ),
    keepStopped: Flag.Boolean("keep-stopped").pipe(
      Flag.withDescription("Leave the servers that mount the volume stopped"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("Volumes.import")(function* ({ volume, file, replace, keepStopped }) {
    if (!replace) return yield* usage("import replaces the volume's files; pass --replace");
    const fs = yield* FileSystem.FileSystem;
    const length = yield* sizeOf(file);
    const response = yield* HttpClientRequest.post(`/api/volumes/${volume}/uploads`).pipe(
      HttpClientRequest.setHeader(Backups.UPLOAD_LENGTH_HEADER, String(length)),
      HttpClientRequest.bodyStream(fs.stream(file), { contentType: "application/octet-stream" }),
      Client.send,
    );
    const { id: backupId } = yield* Effect.flatMap(response.json, decodeBackup);
    // A restore that fails leaves the upload, to try again without sending it.
    yield* Render.err(`uploaded as ${backupId}; restoring it as alloco backup restore would`);
    const api = yield* Client.connect;
    const accepted = yield* api.backups.restoreBackup({
      params: { backupId },
      payload: { keepStopped },
    });
    const operation = yield* Calls.followed(accepted, "done", { backupId });
    yield* Calls.show({ backupId, ...accepted }, operation);
  }),
);
