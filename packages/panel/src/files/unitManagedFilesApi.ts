import { Ids, Runtime } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { lastingLayer } from "../api/apiBundle.ts";
import { follows, followsUnit } from "../api/follows.ts";
import { CodedProblem, codedProblemOf } from "../ui/problem.ts";
import { UnitStorageClient, unitStorageContract } from "../volumes/unitVolumesApi.ts";

export class ListManagedFiles extends UiHttpApi.QueryService<ListManagedFiles>()(
  "panel/ListManagedFiles",
  { ...unitStorageContract, endpoint: "listManagedFiles", ...followsUnit("unit") },
) {}

export class PreviewManagedFile extends UiHttpApi.QueryService<PreviewManagedFile>()(
  "panel/PreviewManagedFile",
  {
    ...unitStorageContract,
    endpoint: "previewManagedFile",
    ...follows("variables", "port", "domain", "unit"),
  },
) {}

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
  static readonly layerLasting = lastingLayer(
    ChangeManagedFile,
    ChangeManagedFile.layer,
    ({ target, change: { op } }) =>
      op === "remove"
        ? { done: `${target} is no longer managed`, refused: `Could not stop managing ${target}` }
        : { done: `${target} saved`, refused: `Could not save ${target}` },
  );
}

export const UnitManagedFilesApiLive = Layer.mergeAll(
  ListManagedFiles.layer,
  PreviewManagedFile.layer,
  ChangeManagedFile.layerLasting,
).pipe(Layer.provide(UnitStorageClient.layer));
