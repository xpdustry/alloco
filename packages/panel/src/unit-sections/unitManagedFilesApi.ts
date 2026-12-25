import { Ids, Runtime } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { lasting } from "../api/Mutations.ts";
import { live, tracked } from "../api/tracked.ts";
import { CodedProblem, codedProblemOf } from "./unitSectionsApi.ts";
import { UnitStorageClient, unitStorageContract } from "./unitVolumesApi.ts";

export class ListManagedFiles extends UiHttpApi.QueryService<ListManagedFiles>()(
  "panel/ListManagedFiles",
  { ...unitStorageContract, endpoint: "listManagedFiles", ...live },
) {
  static readonly layerLive = tracked(ListManagedFiles, {
    shape: "one",
    topics: ["unit"],
    ids: ({ files }, { params }) => [params.unitId, ...files.map(({ id }) => id)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListManagedFiles.layer));
}

export class PreviewManagedFile extends UiHttpApi.QueryService<PreviewManagedFile>()(
  "panel/PreviewManagedFile",
  { ...unitStorageContract, endpoint: "previewManagedFile", ...live },
) {
  static readonly layerLive = tracked(PreviewManagedFile, {
    shape: "list",
    topics: ["variables", "port", "domain", "unit"],
    ids: (_, { params }) => [params.unitId],
    cursor: () => null,
  }).pipe(Layer.provide(PreviewManagedFile.layer));
}

const FileChange = Schema.Union([
  Schema.Struct({ op: Schema.Literal("create"), ...Runtime.ManagedFileCreate.fields }),
  Schema.Struct({
    op: Schema.Literal("update"),
    fileId: Ids.ManagedFileId,
    ...Runtime.ManagedFileUpdate.fields,
  }),
  Schema.Struct({
    op: Schema.Literal("remove"),
    fileId: Ids.ManagedFileId,
    revision: Runtime.ManagedFile.fields.revision,
  }),
]);
export type FileChange = typeof FileChange.Type;

export class ChangeManagedFile extends Command.Service<ChangeManagedFile>()(
  "panel/ChangeManagedFile",
  {
    args: { unitId: Ids.UnitId, target: Schema.String, change: FileChange },
    success: Schema.Void,
    error: CodedProblem,
    invalidates: ({ unitId }) => [ListManagedFiles.entry({ params: { unitId } })],
  },
) {
  static readonly layer = ChangeManagedFile.toLayer(
    Effect.gen(function* () {
      const { storage } = yield* UnitStorageClient;
      const send = (unitId: Ids.UnitId, change: FileChange) => {
        switch (change.op) {
          case "create": {
            const { op: _, ...payload } = change;
            return Effect.asVoid(storage.createManagedFile({ params: { unitId }, payload }));
          }
          case "update": {
            const { op: _, fileId, ...payload } = change;
            return Effect.asVoid(
              storage.updateManagedFile({ params: { unitId, fileId }, payload }),
            );
          }
          case "remove": {
            const { fileId, revision } = change;
            return Effect.asVoid(
              storage.deleteManagedFile({ params: { unitId, fileId }, query: { revision } }),
            );
          }
        }
      };
      return ({ unitId, change }) => send(unitId, change).pipe(Effect.mapError(codedProblemOf));
    }),
  );
  static readonly layerLasting = lasting(ChangeManagedFile, ({ target, change: { op } }) =>
    op === "remove"
      ? { done: `${target} is no longer managed`, refused: `Could not stop managing ${target}` }
      : { done: `${target} saved`, refused: `Could not save ${target}` },
  ).pipe(Layer.provide(ChangeManagedFile.layer));
}

export const UnitManagedFilesApiLive = Layer.mergeAll(
  ListManagedFiles.layerLive,
  PreviewManagedFile.layerLive,
  ChangeManagedFile.layerLasting,
).pipe(Layer.provide(UnitStorageClient.layer));
