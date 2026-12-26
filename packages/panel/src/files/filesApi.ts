import { Files, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Query, UiHttpApi } from "effect/ui";

import { lasting } from "../api/Mutations.ts";
import { live, tracked } from "../api/tracked.ts";
import { nameOf } from "./filePaths.ts";
import { FileProblem, fileProblemOf } from "./fileProblem.ts";
import { FilesApi, FilesClient } from "./filesHttpClient.ts";
import { decodeTextFile, encodeTextFile } from "./textFileCodec.ts";

const contract = { api: FilesApi, client: FilesClient } as const;

export class ListFileRoots extends UiHttpApi.QueryService<ListFileRoots>()("panel/ListFileRoots", {
  ...contract,
  group: "files",
  endpoint: "listFileRoots",
  ...live,
}) {
  static readonly layerLive = tracked(ListFileRoots, {
    shape: "one",
    topics: ["unit", "volume"],
    ids: ({ mounts }, { params }) => [params.unitId, ...mounts.map(({ volumeId }) => volumeId)],
    cursor: () => null,
  }).pipe(Layer.provide(ListFileRoots.layer));
}

export class ListFiles extends UiHttpApi.QueryService<ListFiles>()("panel/ListFiles", {
  ...contract,
  group: "files",
  endpoint: "listFiles",
  staleTime: "5 seconds",
}) {}

export class SearchFile extends Query.Service<SearchFile>()("panel/SearchFile", {
  args: {
    unitId: Ids.UnitId,
    path: Schema.String,
    query: Schema.String,
    caseSensitive: Schema.Boolean,
  },
  success: Files.FileSearch,
  error: FileProblem,
  staleTime: 0,
  refetchOnVisibility: false,
}) {
  static readonly layer = SearchFile.toLayer(
    Effect.map(
      FilesClient,
      ({ files }) =>
        ({ unitId, ...query }) =>
          files
            .searchFile({ params: { unitId }, query: { ...query, limit: Files.SEARCH_LIMIT } })
            .pipe(Effect.mapBoth({ onSuccess: ({ body }) => body, onFailure: fileProblemOf })),
    ),
  );
}

export class ListKeyPatches extends UiHttpApi.QueryService<ListKeyPatches>()(
  "panel/ListKeyPatches",
  { ...contract, group: "storage", endpoint: "listKeyPatches", ...live },
) {
  static readonly layerLive = tracked(ListKeyPatches, {
    shape: "one",
    topics: ["unit"],
    ids: (_, { params }) => [params.unitId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListKeyPatches.layer));
}

const FileRef = { unitId: Ids.UnitId, path: Schema.String };

const Encoding = { bom: Schema.Boolean, eol: Schema.Literals(["\n", "\r\n"]) };

const Content = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String, ...Encoding }),
  Schema.Struct({ kind: Schema.Literal("opaque"), reason: Schema.String }),
]);

export const FileRead = Schema.Struct({
  path: Schema.String,
  version: Files.FileVersion,
  content: Content,
});
export type FileRead = typeof FileRead.Type;

const readTextFile = ({ files }: FilesClient["Service"], unitId: Ids.UnitId, path: string) =>
  files.readFile({ params: { unitId }, query: { path } }).pipe(
    Effect.mapBoth({
      onSuccess: ({ body, headers }) => ({
        path,
        version: headers[Files.FILE_VERSION_HEADER],
        content: decodeTextFile(body),
      }),
      onFailure: fileProblemOf,
    }),
  );

export class ReadFile extends Query.Service<ReadFile>()("panel/ReadFile", {
  /** A round reads the file anew, where the round before may still be on its way. */
  args: { ...FileRef, round: Schema.Finite },
  success: FileRead,
  error: FileProblem,
  staleTime: 0,
}) {
  static readonly layer = ReadFile.toLayer(
    Effect.map(
      FilesClient,
      (client) =>
        ({ unitId, path }) =>
          readTextFile(client, unitId, path),
    ),
  );
}

export class ReadFileOnDisk extends Command.Service<ReadFileOnDisk>()("panel/ReadFileOnDisk", {
  args: FileRef,
  success: FileRead,
  error: FileProblem,
  mode: "switch",
}) {
  static readonly layer = ReadFileOnDisk.toLayer(
    Effect.map(
      FilesClient,
      (client) =>
        ({ unitId, path }) =>
          readTextFile(client, unitId, path),
    ),
  );
}

export class WriteFile extends Command.Service<WriteFile>()("panel/WriteFile", {
  args: {
    ...FileRef,
    ...Encoding,
    text: Schema.String,
    version: Schema.NullOr(Files.FileVersion),
  },
  success: Files.FileSaved,
  error: FileProblem,
}) {
  static readonly layer = WriteFile.toLayer(
    Effect.map(
      FilesClient,
      (client) =>
        ({ unitId, path, text, bom, eol, version }) =>
          client.files
            .writeFile({
              params: { unitId },
              query: version === null ? { path, createOnly: true } : { path },
              headers: version === null ? {} : { "if-match": version },
              payload: encodeTextFile({ bom, eol }, text),
            })
            .pipe(Effect.mapError(fileProblemOf)),
    ),
  );
  static readonly layerLasting = lasting(WriteFile, ({ path }) => ({
    receipt: path,
    done: `${nameOf(path)} saved`,
    refused: `Could not save ${nameOf(path)}`,
  })).pipe(Layer.provide(WriteFile.layer));
}
