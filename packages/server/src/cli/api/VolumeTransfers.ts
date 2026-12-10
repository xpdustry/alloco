/** `alloco volume export` and `alloco volume import`: a volume's data as one `.tar.zst`. */
import { Api, Ids } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import { EXIT, stop, usage } from "./Exit.ts";
import * as Input from "./Input.ts";
import { showAccepted } from "./Operations.ts";
import * as Render from "./Render.ts";
import * as Transfers from "./Transfers.ts";

const decodeDownload = HttpApiClient.decodeResponse(Api, {
  group: "backups",
  endpoint: "downloadBackup",
});

const decodeUpload = HttpApiClient.decodeResponse(Api, {
  group: "backups",
  endpoint: "uploadVolumeArchive",
});

/** Copies the volume on the node as an export, waits for the copy, then streams it to `out`. */
const exportTo = Effect.fn("VolumeTransfers.exportTo")(function* (
  volume: Ids.VolumeId,
  out: string,
) {
  const api = yield* Client.connect;
  const { operationId, backupId } = yield* Calls.sendOn(api, (client) =>
    client.backups.backUpVolume({ params: { volumeId: volume }, query: { kind: "export" } }),
  );
  yield* Calls.awaitOperation(api, operationId);
  const response = yield* Calls.call(
    api.backups.downloadBackup({ params: { backupId }, responseMode: "response-only" }),
  );
  if (response.status < 200 || response.status >= 300) {
    yield* Calls.call(decodeDownload(response));
    return yield* stop(EXIT.failed, `error: node answered HTTP ${response.status}`);
  }
  const bytes = yield* Transfers.save(response, out, volume, "downloading");
  if (out === Input.STDIN) return;
  yield* Render.done(`wrote ${Bytes.format(bytes)} to ${out}`, {
    volumeId: volume,
    operationId,
    backupId,
    path: out,
    bytes,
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
    "Download a volume's files as a .tar.zst, pausing the servers writing it for the copy; managed files are left out",
  ),
);

/**
 * Uploads `local` with its length, then restores the volume from it, following the restore with
 * `--wait`. A refused or failed restore leaves the upload listed, to restore again without
 * sending it.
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
    HttpClientRequest.bodyStream(counted(fs.stream(local)), {
      contentType: "application/octet-stream",
      contentLength: length,
    }),
  );
  const uploaded = yield* Calls.call(
    Effect.flatMap(client.execute(request), (response) => decodeUpload(response)),
  );
  const api = yield* Client.connect;
  const again = `alloco backup restore ${uploaded.id}${input.keepStopped ? " --keep-stopped" : ""}`;
  const retry = `the archive is kept as ${uploaded.id}; import it again with \`${again}\``;
  const accepted = yield* Calls.sendOn(
    api,
    (v1) =>
      v1.backups.restoreBackup({
        params: { backupId: uploaded.id },
        payload: { keepStopped: input.keepStopped },
      }),
    { 403: retry, 409: retry, 422: retry, 503: retry },
  );
  if (yield* Calls.waiting) yield* Calls.awaitOperation(api, accepted.operationId, retry);
  yield* showAccepted(accepted);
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
    "Replace a volume's files with an archive: stops the servers mounting it, takes a safety backup, lands the files, and starts them again",
  ),
);

export const transfers = [volumeExport, volumeImport] as const;
