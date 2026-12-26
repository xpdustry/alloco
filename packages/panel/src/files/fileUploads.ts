import { Files, Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command } from "effect/ui";
import { HtmlFiles } from "effect/ui/html";

import { lasting } from "../api/Mutations.ts";
import { isSameEntry } from "./fileListing.ts";
import { followOperation } from "./fileOperationFollower.ts";
import { joinPath, nameOf } from "./filePaths.ts";
import {
  CANCELLED,
  explain,
  FileProblem,
  fileProblem,
  fileProblemOf,
  LOOK_FIRST,
} from "./fileProblem.ts";
import { ListFiles } from "./filesApi.ts";
import { FilesClient } from "./filesHttpClient.ts";
import { type Cancel, FileTransfers, type Report } from "./fileTransfers.ts";

export const HeldFile = Schema.Struct({
  id: Schema.Finite,
  path: Schema.String,
  size: Schema.Finite,
  over: Schema.NullOr(Files.FileEntry),
});
export type HeldFile = typeof HeldFile.Type;

export const UploadProblem = Schema.Struct({
  ...FileProblem.fields,
  conflicts: Schema.Array(HeldFile),
  failed: Schema.Finite,
});
type UploadProblem = typeof UploadProblem.Type;

/** A `File` cannot be encoded, so a Model keeps the id of one held here. */
class HeldFiles extends Context.Service<
  HeldFiles,
  {
    readonly hold: (
      files: ReadonlyArray<readonly [string, File]>,
    ) => Effect.Effect<ReadonlyArray<HeldFile>>;
    readonly find: (id: number) => Effect.Effect<File, FileProblem>;
    readonly release: (id: number) => Effect.Effect<void>;
  }
>()("panel/HeldFiles") {
  static readonly layer = Layer.effect(
    HeldFiles,
    Effect.gen(function* () {
      const held = yield* Ref.make<ReadonlyMap<number, File>>(new Map());
      const last = yield* Ref.make(0);
      return HeldFiles.of({
        hold: Effect.forEach(
          ([path, file]) =>
            Effect.gen(function* () {
              const id = yield* Ref.updateAndGet(last, (each) => each + 1);
              yield* Ref.update(held, (files) => new Map(files).set(id, file));
              return { id, path, size: file.size, over: null };
            }),
          { concurrency: 1 },
        ),
        find: (id) =>
          Effect.flatMap(Ref.get(held), (files) => {
            const file = files.get(id);
            return file === undefined
              ? Effect.fail(fileProblem("The file was released", "Choose the file again."))
              : Effect.succeed(file);
          }),
        release: (id) =>
          Ref.update(held, (files) => new Map([...files].filter(([each]) => each !== id))),
      });
    }),
  );
}

export class HoldFiles extends Command.Service<HoldFiles>()("panel/HoldFiles", {
  args: {
    folder: Schema.String,
    files: Schema.Array(Schema.instanceOf(File)),
    as: Schema.optionalKey(Schema.String),
  },
  success: Schema.Array(HeldFile),
}) {
  static readonly layer = HoldFiles.toLayer(
    Effect.map(
      HeldFiles,
      ({ hold }) =>
        ({ folder, files, as }) =>
          hold(files.map((file) => [joinPath(folder, as ?? file.name), file] as const)),
    ),
  );
}

export class ReleaseFile extends Command.Service<ReleaseFile>()("panel/ReleaseFile", {
  args: { id: Schema.Finite },
}) {
  static readonly layer = ReleaseFile.toLayer(
    Effect.map(
      HeldFiles,
      ({ release }) =>
        ({ id }) =>
          release(id),
    ),
  );
}

const TAKEN = fileProblem(
  "The name is taken",
  "An item that is not a file already has this name.",
  { status: 409 },
);

const STOPPED = fileProblem("Cancelled", null, { code: CANCELLED });

const LEFT = "What was sent may take up space on the node for up to 24 hours.";

const UNSURE: UploadProblem = {
  ...fileProblem("Could not confirm how the upload ended", LOOK_FIRST, { unconfirmed: true }),
  conflicts: [],
  failed: 1,
};

const sendFile = Effect.fn("sendFile")(function* (
  client: FilesClient["Service"],
  unitId: Ids.UnitId,
  { path, over }: HeldFile,
  file: File,
  onProgress: (fraction: number) => Effect.Effect<void>,
  { asked }: Cancel,
) {
  const { id: uploadId, ...upload } = yield* client.files
    .createUpload({
      params: { unitId },
      payload: { path, totalBytes: file.size, ifMatch: over === null ? null : "*" },
    })
    .pipe(Effect.mapError(fileProblemOf));
  const params = { uploadId };
  /** Whether the node let go of what was sent. */
  const abort = client.files.abortUpload({ params }).pipe(
    Effect.timeout("5 seconds"),
    Effect.mapError(fileProblemOf),
    Effect.retry({
      times: 3,
      schedule: Schedule.spaced("1 second"),
      while: ({ status }) => status === null || status >= 500,
    }),
    Effect.match({ onSuccess: () => true, onFailure: ({ status }) => status === 404 }),
  );
  const send = Effect.gen(function* () {
    for (let offset = upload.offset; offset < file.size; offset += upload.chunkBytes) {
      const chunk = file.slice(offset, offset + upload.chunkBytes);
      const payload = yield* HtmlFiles.readAsBytes(chunk);
      yield* client.files.appendUploadChunk({ params, query: { offset }, payload });
      yield* onProgress(Math.min(1, (offset + chunk.size) / file.size));
    }
  }).pipe(Effect.mapError(fileProblemOf));
  // The node lands a file it has whole, so only the sending can be called off.
  const { operationId } = yield* send.pipe(
    Effect.raceFirst(Effect.andThen(asked, Effect.fail(STOPPED))),
    Effect.andThen(client.files.completeUpload({ params })),
    Effect.mapError(fileProblemOf),
    Effect.onInterrupt(() => abort),
    Effect.catch((problem) =>
      Effect.flatMap(abort, (freed) =>
        Effect.fail(freed || problem.code !== CANCELLED ? problem : { ...problem, detail: LEFT }),
      ),
    ),
  );
  yield* followOperation(client, operationId).pipe(
    Effect.tapError(({ unconfirmed }) => (unconfirmed === true ? Effect.void : abort)),
  );
});

interface Failure {
  readonly name: string;
  readonly problem: FileProblem;
}

const reasonOf = ({ name, problem }: Failure) => `${name}: ${explain(problem)}`;

const summary = (
  conflicts: ReadonlyArray<HeldFile>,
  failures: ReadonlyArray<Failure>,
): UploadProblem => {
  const [first] = failures;
  const kept = conflicts.map(({ path }) => `${nameOf(path)}: already exists.`);
  const reasons = failures.map(reasonOf);
  const title =
    first?.problem.unconfirmed === true
      ? `Could not confirm ${first.name} was uploaded`
      : first !== undefined && failures.length === 1
        ? `Could not upload ${first.name}`
        : "Some files were not uploaded";
  return {
    ...fileProblem(title, [...reasons, ...kept].join(" ")),
    conflicts,
    failed: failures.length,
  };
};

export class UploadFiles extends Command.Service<UploadFiles>()("panel/UploadFiles", {
  args: { unitId: Ids.UnitId, folder: Schema.String, files: Schema.Array(HeldFile) },
  /** Whether it was asked to stop, and had every file in place first. */
  success: Schema.Boolean,
  error: UploadProblem,
  mode: "queue",
  invalidates: () => [ListFiles],
}) {
  static readonly layer = UploadFiles.toLayer(
    Effect.gen(function* () {
      const client = yield* FilesClient;
      const transfers = yield* FileTransfers;
      const held = yield* HeldFiles;

      const entriesOf = (unitId: Ids.UnitId, folder: string) =>
        client.files
          .listFiles({ params: { unitId }, query: { path: folder } })
          .pipe(Effect.mapBoth({ onSuccess: ({ entries }) => entries, onFailure: fileProblemOf }));

      const uploadOne = Effect.fn("uploadOne")(function* (
        unitId: Ids.UnitId,
        folder: string,
        item: HeldFile,
        report: (fraction: number) => Effect.Effect<void>,
        cancel: Cancel,
      ) {
        const there = Effect.map(
          entriesOf(unitId, folder),
          (entries) => entries.find(({ name }) => name === nameOf(item.path)) ?? null,
        );
        const conflictWith = (over: Files.FileEntry | null) =>
          over !== null && over.type !== "file"
            ? Effect.fail(TAKEN)
            : Effect.succeed({ ...item, over });
        const now = yield* there;
        if (now !== null && !isSameEntry(item.over, now)) return yield* conflictWith(now);
        const file = yield* held.find(item.id);
        return yield* sendFile(client, unitId, { ...item, over: now }, file, report, cancel).pipe(
          Effect.as(null),
          Effect.catchIf(
            ({ code }) => code === "already_exists" || code === "stale_revision",
            () => Effect.flatMap(there, conflictWith),
          ),
        );
      });

      const uploadAll = Effect.fn("uploadAll")(function* (
        unitId: Ids.UnitId,
        folder: string,
        files: ReadonlyArray<HeldFile>,
        report: Report,
        cancel: Cancel,
      ) {
        const conflicts: Array<HeldFile> = [];
        const failures: Array<Failure> = [];
        let landed = 0;
        let stopped: FileProblem | null = null;
        for (const [index, item] of files.entries()) {
          if (yield* cancel.isAsked) stopped = STOPPED;
          if (stopped !== null) break;
          const name = nameOf(item.path);
          const label =
            files.length === 1
              ? `Uploading ${name}`
              : `Uploading ${name} (${index + 1} of ${files.length})`;
          yield* report(label, 0);
          const sent = yield* uploadOne(
            unitId,
            folder,
            item,
            (fraction) => report(label, fraction),
            cancel,
          ).pipe(Effect.result);
          if (Result.isSuccess(sent) && sent.success !== null) {
            conflicts.push(sent.success);
            continue;
          }
          if (Result.isFailure(sent) && sent.failure.code === CANCELLED) {
            stopped = sent.failure;
            break;
          }
          if (Result.isSuccess(sent)) landed += 1;
          else failures.push({ name, problem: sent.failure });
          yield* held.release(item.id);
        }
        if (landed === files.length) return yield* cancel.isAsked;
        if (stopped === null) return yield* Effect.fail(summary(conflicts, failures));
        yield* Effect.forEach(files, ({ id }) => held.release(id), {
          concurrency: 1,
          discard: true,
        });
        const kept = `${landed} of ${files.length} files ${landed === 1 ? "was" : "were"} already uploaded.`;
        const reasons = [
          ...(landed === 0 ? [] : [kept]),
          ...failures.map(reasonOf),
          stopped.detail ?? "",
        ].filter(Str.isNonEmpty);
        const told = reasons.length === 0 ? null : reasons.join(" ");
        return yield* Effect.fail<UploadProblem>({
          ...STOPPED,
          detail: told,
          conflicts: [],
          failed: failures.length,
        });
      });

      return ({ unitId, folder, files }) =>
        transfers.run({ unitId, label: "Uploading", unsure: UNSURE }, (report, cancel) =>
          uploadAll(unitId, folder, files, report, cancel),
        );
    }),
  );
  static readonly layerLasting = lasting(UploadFiles, ({ files: [first, ...others] }) => ({
    done: others.length === 0 ? `${nameOf(first?.path ?? "")} uploaded` : "Files uploaded",
    refused: "Some files were not uploaded",
  })).pipe(Layer.provide(UploadFiles.layer));
}

export const UploadsLive = Layer.mergeAll(
  HoldFiles.layer,
  ReleaseFile.layer,
  UploadFiles.layerLasting,
).pipe(Layer.provide(HeldFiles.layer));
