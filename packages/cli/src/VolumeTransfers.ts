/** `alloco volume export` and `alloco volume import`: a volume's data as one `.tar.zst`. */
import { Api, Backups, Ids, Retention } from "@alloco/contract";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Transfers from "./ArchiveTransferClient.ts";
import * as Args from "./CliArgs.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";

const decodeDownload = HttpApiClient.decodeResponse(Api, {
  group: "backups",
  endpoint: "downloadBackup",
});

const decodeUpload = HttpApiClient.decodeResponse(Api, {
  group: "backups",
  endpoint: "uploadVolumeArchive",
});

const showCopying = (out: string) =>
  Calls.outcome(Backups.BackupAccepted, ({ operationId, backupId }) => [
    `copying into ${backupId}; ${Calls.startedLine(operationId)}`,
    `then download it with: alloco backup download ${backupId} --out ${out}`,
  ]);

/**
 * Copies the volume on the node as an export, waits for the copy, then streams it to `out`; with
 * `--no-wait`, says how to download the copy once it is there.
 */
const exportTo = Effect.fn("VolumeTransfers.exportTo")(function* (
  volume: Ids.VolumeId,
  out: string,
) {
  const api = yield* Client.connect;
  const accepted = yield* Calls.call(
    api.backups.backUpVolume({ params: { volumeId: volume }, query: { kind: "export" } }),
  );
  if (!(yield* Calls.waiting)) {
    return yield* showCopying(out)({ answer: accepted, operation: null });
  }
  const { operationId, backupId } = accepted;
  const operation = yield* Calls.awaitOperation(api, operationId, undefined, { backupId });
  const response = yield* Calls.call(
    api.backups.downloadBackup({ params: { backupId }, responseMode: "response-only" }),
  );
  yield* Transfers.save(response, out, {
    decode: decodeDownload,
    what: volume,
    shown: "downloading",
    details: {
      volumeId: volume,
      operationId,
      backupId,
      path: out,
      operation: yield* Calls.operationWire(operation),
    },
  });
});

const volumeExport = Command.make(
  "export",
  {
    volume: Args.volume,
    out: Flag.String("out").pipe(
      Flag.withAlias("o"),
      Flag.withMetavar("FILE"),
      Flag.withDescription(
        "Where to write the archive, a zstd-compressed tar (default: VOLUME.tar.zst); - writes it to stdout",
      ),
      Flag.optional,
    ),
  },
  ({ volume, out }) =>
    exportTo(
      volume,
      Option.getOrElse(out, () => `${volume}.tar.zst`),
    ),
).pipe(
  Command.withDescription(
    `Download a .tar.zst archive without managed files. During the copy, alloco stops game servers and pauses apps that write to the volume. With --no-wait, use alloco backup download within ${Retention.EXPORT_KEPT_HOURS} hours. A new export replaces the previous one`,
  ),
);

/**
 * Uploads `local` with its length, then restores the volume from it and waits for the restore. A
 * refused or failed restore leaves the upload listed, to restore again without sending it.
 */
const importFrom = Effect.fn("VolumeTransfers.importFrom")(function* (
  volume: Ids.VolumeId,
  local: string,
  input: { readonly keepStopped: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs
    .stat(local)
    .pipe(
      Effect.catch((error) => stop(EXIT.failed, `error: cannot read ${local}: ${error.message}`)),
    );
  if (info.type !== "File") return yield* usage(`${local} is not a regular file`);
  const length = Number(info.size);
  const counted = yield* Transfers.progress("uploading", length);
  const client = yield* Client.connectRaw;
  const request = HttpClientRequest.post(`/v1/volumes/${volume}/uploads`).pipe(
    HttpClientRequest.setHeader(Backups.UPLOAD_LENGTH_HEADER, String(length)),
    HttpClientRequest.bodyStream(counted(fs.stream(local)), {
      contentType: "application/octet-stream",
    }),
  );
  const uploaded = yield* Calls.call(
    Effect.flatMap(client.execute(request), (response) => decodeUpload(response)),
  );
  const api = yield* Client.connect;
  const again = `alloco backup restore ${uploaded.id}${input.keepStopped ? " --keep-stopped" : ""}`;
  const retry = `the archive is kept as ${uploaded.id}; import it again with \`${again}\``;
  const accepted = yield* Calls.call(
    api.backups.restoreBackup({
      params: { backupId: uploaded.id },
      payload: { keepStopped: input.keepStopped },
    }),
    { 403: retry, 409: retry, 422: retry, 503: retry },
  );
  const outcome = yield* Calls.followed(api, accepted, { hint: retry });
  yield* Calls.outcome(Backups.OperationAccepted, ({ operationId }, ended) => [
    ended === null
      ? `importing ${local} into ${volume}; ${Calls.startedLine(operationId)}`
      : `imported ${local} into ${volume} (${operationId})`,
  ])(outcome);
});

const volumeImport = Command.make(
  "import",
  {
    volume: Args.volume,
    local: Argument.String("file").pipe(
      Argument.withDescription("Archive to import: a tar (plain, gz, xz, zst, bz2) or a zip"),
    ),
    replace: Flag.Boolean("replace").pipe(
      Flag.withDescription(
        "Required: acknowledges that the volume's files are deleted and replaced with the archive",
      ),
      Flag.withDefault(false),
    ),
    keepStopped: Flag.Boolean("keep-stopped").pipe(
      Flag.withDescription("Leave the servers mounting the volume stopped afterwards"),
      Flag.withDefault(false),
    ),
  },
  ({ volume, local, replace, keepStopped }) =>
    replace
      ? importFrom(volume, local, { keepStopped })
      : usage("import replaces the volume's contents; pass --replace"),
).pipe(
  Command.withDescription(
    "Stop servers using the volume, take a safety backup and replace its contents with the archive. Unless you pass --keep-stopped, request a restart without waiting for readiness",
  ),
);

export const transfers = [volumeExport, volumeImport] as const;
