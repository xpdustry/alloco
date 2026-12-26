import { Files, Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";
import { HtmlFiles } from "effect/ui/html";

import { lasting } from "../api/Mutations.ts";
import { isSameEntry } from "./fileListing.ts";
import { followOperation } from "./fileOperationFollower.ts";
import { joinPath, nameOf } from "./filePaths.ts";
import { explain, FileProblem, fileProblem, fileProblemOf } from "./fileProblem.ts";
import { ListFiles } from "./filesApi.ts";
import { FilesClient } from "./filesHttpClient.ts";
import { FileTransfers, type Report } from "./fileTransfers.ts";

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

const sendFile = Effect.fn("sendFile")(function* (
  client: FilesClient["Service"],
  unitId: Ids.UnitId,
  { path, over }: HeldFile,
  file: File,
  onProgress: (fraction: number) => Effect.Effect<void>,
) {
  const { id: uploadId, ...upload } = yield* client.files
    .createUpload({
      params: { unitId },
      payload: { path, totalBytes: file.size, ifMatch: over === null ? null : "*" },
    })
    .pipe(Effect.mapError(fileProblemOf));
  const params = { uploadId };
  const abort = Effect.ignore(client.files.abortUpload({ params }));
  const operationId = yield* Effect.gen(function* () {
    for (let offset = upload.offset; offset < file.size; offset += upload.chunkBytes) {
      const chunk = file.slice(offset, offset + upload.chunkBytes);
      const payload = yield* HtmlFiles.readAsBytes(chunk);
      yield* client.files.appendUploadChunk({ params, query: { offset }, payload });
      yield* onProgress(Math.min(1, (offset + chunk.size) / file.size));
    }
    const accepted = yield* client.files.completeUpload({ params });
    return accepted.operationId;
  }).pipe(
    Effect.mapError(fileProblemOf),
    Effect.onError(() => abort),
  );
  yield* followOperation(client, operationId).pipe(
    Effect.tapError(({ unconfirmed }) => (unconfirmed === true ? Effect.void : abort)),
  );
});

export class UploadFiles extends Command.Service<UploadFiles>()("panel/UploadFiles", {
  args: { unitId: Ids.UnitId, folder: Schema.String, files: Schema.Array(HeldFile) },
  success: Schema.Void,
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
        return yield* sendFile(client, unitId, { ...item, over: now }, file, report).pipe(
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
      ) {
        const conflicts: Array<HeldFile> = [];
        const failures: Array<{ readonly name: string; readonly problem: FileProblem }> = [];
        for (const [index, item] of files.entries()) {
          const name = nameOf(item.path);
          const label =
            files.length === 1
              ? `Uploading ${name}`
              : `Uploading ${name} (${index + 1} of ${files.length})`;
          yield* report(label, 0);
          const conflict = yield* uploadOne(unitId, folder, item, (fraction) =>
            report(label, fraction),
          ).pipe(
            Effect.catch((problem) =>
              Effect.sync(() => {
                failures.push({ name, problem });
                return null;
              }),
            ),
          );
          if (conflict === null) yield* held.release(item.id);
          else conflicts.push(conflict);
        }
        return { conflicts, failures };
      });

      const summary = (
        conflicts: ReadonlyArray<HeldFile>,
        failures: ReadonlyArray<{ readonly name: string; readonly problem: FileProblem }>,
      ): UploadProblem => {
        const [first] = failures;
        const kept = conflicts.map(({ path }) => `${nameOf(path)}: already exists.`);
        const reasons = failures.map(({ name, problem }) => `${name}: ${explain(problem)}`);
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

      return ({ unitId, folder, files }) =>
        transfers
          .run({ unitId, label: "Uploading", cancellable: true }, (report) =>
            uploadAll(unitId, folder, files, report),
          )
          .pipe(
            Effect.tapError(() =>
              Effect.forEach(files, ({ id }) => held.release(id), {
                concurrency: 1,
                discard: true,
              }),
            ),
            Effect.mapError((problem): UploadProblem => ({ ...problem, conflicts: [], failed: 1 })),
            Effect.flatMap(({ conflicts, failures }) =>
              conflicts.length + failures.length === 0
                ? Effect.void
                : Effect.fail(summary(conflicts, failures)),
            ),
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
