import { Backups, Ids } from "@alloco/contract";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Query, UiSchema } from "effect/ui";

import { refusalOfView } from "../api/viewAs.ts";
import { Problem, problemOf, UNCONFIRMED } from "../ui/problem.ts";
import { ListProjectBackups } from "./backupsApi.ts";

export const UploadStep = UiSchema.TaggedEnum({
  Sending: { bytes: Schema.Finite },
  Sent: {},
  Stored: { backupId: Ids.BackupId },
});
export type UploadStep = typeof UploadStep.Type;

const UNREACHABLE: Problem = {
  title: "Unable to reach the node.",
  detail: null,
  requestId: null,
  status: null,
};

const decodeStored = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Ids.BackupId })),
);
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const refusalIn = (request: XMLHttpRequest): Problem => {
  // The archive is sent whole by now: without an answer of the node's own, it may be stored.
  if (request.status < 300 || request.status === 502 || request.status === 504) return UNCONFIRMED;
  const problem = problemOf(Option.getOrNull(decodeAnswer(request.responseText)));
  return {
    ...problem,
    status: request.status,
    requestId: problem.requestId ?? request.getResponseHeader("x-request-id"),
  };
};

const sendWithProgress = (volumeId: Ids.VolumeId, file: File) =>
  Stream.callback<UploadStep, Problem>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        // oxlint-disable-next-line alloco/no-direct-fetch-in-ui -- only XMLHttpRequest reports upload progress, which the typed client cannot.
        const request = new XMLHttpRequest();
        let sent = false;
        request.open("POST", `/api/volumes/${volumeId}/uploads`);
        request.setRequestHeader("content-type", "application/octet-stream");
        request.setRequestHeader(Backups.UPLOAD_LENGTH_HEADER, `${file.size}`);
        request.upload.addEventListener("progress", ({ loaded }) => {
          Queue.offerUnsafe(queue, UploadStep.Sending({ bytes: loaded }));
        });
        request.upload.addEventListener("load", () => {
          sent = true;
          Queue.offerUnsafe(queue, UploadStep.Sent());
        });
        request.addEventListener("load", () => {
          const stored = decodeStored(request.responseText);
          if (request.status < 300 && Option.isSome(stored)) {
            Queue.offerUnsafe(queue, UploadStep.Stored({ backupId: stored.value.id }));
            Queue.endUnsafe(queue);
          } else Queue.failCauseUnsafe(queue, Cause.fail(refusalIn(request)));
        });
        request.addEventListener("error", () => {
          Queue.failCauseUnsafe(queue, Cause.fail(sent ? UNCONFIRMED : UNREACHABLE));
        });
        request.send(file);
        return request;
      }),
      (request) => Effect.sync(() => request.abort()),
    ),
  );

export class ArchiveTransport extends Context.Service<
  ArchiveTransport,
  {
    readonly send: (volumeId: Ids.VolumeId, file: File) => Stream.Stream<UploadStep, Problem>;
  }
>()("panel/ArchiveTransport") {
  static readonly layerBrowser = Layer.succeed(ArchiveTransport, {
    send: (volumeId, file) =>
      Stream.suspend(() => {
        const refusal = refusalOfView();
        return refusal === null
          ? sendWithProgress(volumeId, file)
          : Stream.fail(problemOf(refusal));
      }),
  });
}

/** A Model must stay encodable, so the chosen file waits here until the upload starts. */
class ChosenArchives extends Context.Service<
  ChosenArchives,
  Ref.Ref<ReadonlyMap<Ids.VolumeId, File>>
>()("panel/ChosenArchives") {
  static readonly layer = Layer.effect(
    ChosenArchives,
    Ref.make<ReadonlyMap<Ids.VolumeId, File>>(new Map()),
  );
}

export const ChosenArchive = Schema.Struct({ name: Schema.String, size: Schema.Finite });
export type ChosenArchive = typeof ChosenArchive.Type;

export class ChooseArchive extends Command.Service<ChooseArchive>()("panel/ChooseArchive", {
  args: { volumeId: Ids.VolumeId, file: Schema.instanceOf(File) },
  success: ChosenArchive,
}) {
  static readonly layer = ChooseArchive.toLayer(
    Effect.map(
      ChosenArchives,
      (chosen) =>
        ({ volumeId, file }) =>
          Ref.update(chosen, (files) => new Map(files).set(volumeId, file)).pipe(
            Effect.as({ name: file.name, size: file.size }),
          ),
    ),
  );
}

export class UploadArchive extends Command.Service<UploadArchive>()("panel/UploadArchive", {
  args: { volumeId: Ids.VolumeId },
  success: UploadStep,
  error: Problem,
  stream: true,
}) {
  static readonly layer = UploadArchive.toLayer(
    Effect.gen(function* () {
      const chosen = yield* ChosenArchives;
      const transport = yield* ArchiveTransport;
      const cache = yield* Query.Cache;
      return ({ volumeId }) =>
        Stream.unwrap(
          Effect.map(Ref.get(chosen), (files) => {
            const file = files.get(volumeId);
            return file === undefined
              ? Stream.fail({ ...UNREACHABLE, title: "Choose the archive again.", status: 0 })
              : transport.send(volumeId, file);
          }),
        ).pipe(Stream.ensuring(cache.invalidate(ListProjectBackups)));
    }),
  );
}

export const archiveUploadLayer = Layer.mergeAll(ChooseArchive.layer, UploadArchive.layer).pipe(
  Layer.provide(ChosenArchives.layer),
);
