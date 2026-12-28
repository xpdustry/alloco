import { Files, Ids, Runtime } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { lastingLayer } from "../api/apiBundle.ts";
import { Mutations } from "../api/Mutations.ts";
import { ServerClient } from "../api/ServerApi.ts";
import { plural } from "../ui/format.ts";
import { Undos } from "../ui/undo.ts";
import { relist } from "./fileListing.ts";
import { followOperation, stopOperation } from "./fileOperationFollower.ts";
import { joinPath, nameOf, parentOf } from "./filePaths.ts";
import {
  CANCELLED,
  LOOK_FIRST,
  explain,
  FileProblem,
  fileProblem,
  fileProblemOf,
  isAboutOnePath,
  isBlockedByPermissions,
} from "./fileProblem.ts";
import { ListFiles, ListKeyPatches } from "./filesApi.ts";
import { FilesApi, FilesClient } from "./filesHttpClient.ts";
import { FileTransfers, type Report } from "./fileTransfers.ts";

const contract = { api: FilesApi, client: FilesClient } as const;

const UnitRef = { unitId: Ids.UnitId };

const relistsFolders = () => [ListFiles];

export class RefreshFolder extends Command.Service<RefreshFolder>()("panel/RefreshFolder", {
  args: { ...UnitRef, path: Schema.String },
  success: Schema.Void,
  error: Schema.Never,
  invalidates: ({ unitId, path }) => [ListFiles.entry({ params: { unitId }, query: { path } })],
}) {
  static readonly layer = RefreshFolder.toLayer(Effect.succeed(() => Effect.void));
}

export class CreateItem extends Command.Service<CreateItem>()("panel/CreateItem", {
  args: { ...UnitRef, path: Schema.String, kind: Schema.Literals(["file", "folder"]) },
  success: Schema.Void,
  error: FileProblem,
  invalidates: relistsFolders,
}) {
  static readonly layer = CreateItem.toLayer(
    Effect.map(FilesClient, ({ files }) => ({ unitId, path, kind }) => {
      const params = { unitId };
      const created =
        kind === "folder"
          ? files.makeDirectory({ params, payload: { path } })
          : files.writeFile({
              params,
              query: { path, createOnly: true },
              headers: {},
              payload: new Uint8Array(),
            });
      return created.pipe(Effect.asVoid, Effect.mapError(fileProblemOf));
    }),
  );
  static readonly layerLasting = lastingLayer(CreateItem, CreateItem.layer, ({ path }) => ({
    done: `${nameOf(path)} created`,
    refused: `Could not create ${nameOf(path)}`,
  }));
}

const changeEach = Effect.fn("changeEach")(function* <A>(
  items: ReadonlyArray<A>,
  {
    report,
    pathOf,
    labelOf,
    change,
    refused,
  }: {
    readonly report: Report;
    readonly pathOf: (item: A) => string;
    readonly labelOf: (item: A) => string;
    readonly change: (item: A) => Effect.Effect<void, FileProblem>;
    readonly refused: string;
  },
) {
  const failures: Array<{ readonly path: string; readonly problem: FileProblem }> = [];
  for (const [index, item] of items.entries()) {
    yield* report(labelOf(item), items.length === 1 ? null : index / items.length);
    const problem = yield* Effect.flip(change(item)).pipe(Effect.orElseSucceed(() => null));
    if (problem === null) continue;
    failures.push({ path: pathOf(item), problem });
    if (!isAboutOnePath(problem)) break;
  }
  const [first] = failures;
  if (first === undefined) return;
  if (items.length === 1) return yield* Effect.fail(first.problem);
  const reasons = failures.map(({ path, problem }) => `${nameOf(path)}: ${explain(problem)}`);
  return yield* Effect.fail(fileProblem(refused, reasons.join(" "), { ...codeOf(first.problem) }));
});

const codeOf = ({ code }: FileProblem) => (code === undefined ? {} : { code });

const UNMOVED = "Could not move every item";

type Moves = ReadonlyArray<Files.FileRename>;

const whatMoved = (moves: Moves) =>
  moves.length === 1 ? nameOf(moves[0]?.from ?? "") : plural(moves.length, "item");

export const movedWords = (moves: Moves) =>
  `Moved ${whatMoved(moves)} to ${parentOf(moves[0]?.to ?? "/")}`;

/** Names the undo offered for these moves. */
export const moveId = (moves: Moves) => `move:${moves.map(({ to }) => to).join("\n")}`;

export class MoveFiles extends Command.Service<MoveFiles>()("panel/MoveFiles", {
  args: { ...UnitRef, moves: Schema.Array(Files.FileRename) },
  success: Schema.Void,
  error: FileProblem,
  invalidates: relistsFolders,
}) {
  static readonly layer = MoveFiles.toLayer(
    Effect.gen(function* () {
      const client = yield* FilesClient;
      const transfers = yield* FileTransfers;
      return ({ unitId, moves }) =>
        transfers.run({ unitId, label: "Moving" }, (report) =>
          changeEach(moves, {
            report,
            pathOf: ({ from }) => from,
            labelOf: ({ from }) => `Moving ${nameOf(from)}`,
            refused: "Some items were not moved",
            change: (payload) =>
              client.files.renameFile({ params: { unitId }, payload }).pipe(
                Effect.mapError(fileProblemOf),
                Effect.flatMap(({ operationId }) => followOperation(client, operationId)),
              ),
          }),
        );
    }),
  );
  static readonly layerLasting = MoveFiles.toLayer(
    Effect.gen(function* () {
      const move = yield* MoveFiles;
      const mutations = yield* Mutations;
      const undos = yield* Undos;
      const transfers = yield* FileTransfers;
      return ({ unitId, moves }) => {
        const what = whatMoved(moves);
        const back = moves.map(({ from, to }) => ({ from: to, to: from }));
        const undo = mutations
          .run(
            { done: `Moved ${what} back`, refused: UNMOVED, invalidates: [ListFiles] },
            move({ unitId, moves: back }),
          )
          .pipe(
            Effect.tap(() =>
              transfers.announce(
                unitId,
                moves.map(({ from }) => from),
              ),
            ),

            Effect.match({
              onSuccess: () => ({ done: true, title: `Moved ${what} back`, detail: "" }),
              onFailure: (problem) => ({
                done: false,
                title: `Could not move ${what} back`,
                detail: explain(problem),
              }),
            }),
          );
        return mutations
          .run(
            { done: movedWords(moves), refused: UNMOVED, invalidates: [ListFiles] },
            move({ unitId, moves }),
          )
          .pipe(Effect.tap(Effect.sync(() => undos.offer(moveId(moves), undo))));
      };
    }),
  ).pipe(Layer.provide(MoveFiles.layer));
}

const CHANGED = "folder_changed";

const BLOCKED_SHOWN = 3;

/** The node names each path that it could not delete. */
const blockedLines = (detail: string) => {
  const lines = detail.split("\n").filter((line) => line.trim() !== "");
  const more = lines.length - BLOCKED_SHOWN;
  return [...lines.slice(0, BLOCKED_SHOWN), ...(more > 0 ? [`And ${more} more`] : [])];
};

const explainBlocked = (problem: FileProblem): FileProblem =>
  isBlockedByPermissions(problem)
    ? {
        ...problem,
        title: "Permissions blocked some deletions",
        detail:
          "The owner needs write and execute permission on these folders. Change that in the server's shell, then try again.",
        points: blockedLines(problem.detail ?? ""),
      }
    : problem;

export class DeleteFiles extends Command.Service<DeleteFiles>()("panel/DeleteFiles", {
  args: { ...UnitRef, folder: Schema.String, entries: Schema.Array(Files.FileEntry) },
  success: Schema.Void,
  error: FileProblem,
  invalidates: relistsFolders,
}) {
  static readonly layer = DeleteFiles.toLayer(
    Effect.gen(function* () {
      const client = yield* FilesClient;
      const transfers = yield* FileTransfers;
      return ({ unitId, folder, entries }) =>
        transfers.run({ unitId, label: "Deleting" }, (report) =>
          Effect.gen(function* () {
            const listing = yield* client.files
              .listFiles({ params: { unitId }, query: { path: folder } })
              .pipe(Effect.mapError(fileProblemOf));
            const now = relist(entries, listing);
            if (now.changed)
              return yield* Effect.fail(
                fileProblem(
                  "This folder changed",
                  "A selected name now belongs to another kind of item. Check the folder, then delete again.",
                  { code: CHANGED },
                ),
              );
            return yield* changeEach(now.entries, {
              report,
              pathOf: ({ name }) => name,
              labelOf: ({ name }) => `Deleting ${name}`,
              refused: "Some items were not deleted",
              change: ({ name }) =>
                client.files
                  .deleteFile({ params: { unitId }, payload: { path: joinPath(folder, name) } })
                  .pipe(
                    Effect.mapError(fileProblemOf),
                    Effect.flatMap(({ operationId }) => followOperation(client, operationId)),
                    Effect.catchIf(
                      ({ status }) => status === 404,
                      () => Effect.void,
                    ),
                  ),
            }).pipe(Effect.mapError(explainBlocked));
          }),
        );
    }),
  );
  static readonly layerLasting = lastingLayer(DeleteFiles, DeleteFiles.layer, ({ entries }) => ({
    done: `${plural(entries.length, "item")} deleted`,
    refused: "Could not delete every item",
  }));
}

export class ExtractArchive extends Command.Service<ExtractArchive>()("panel/ExtractArchive", {
  args: { ...UnitRef, ...Files.ArchiveExtract.fields },
  success: Schema.Void,
  error: FileProblem,
  invalidates: relistsFolders,
}) {
  static readonly layer = ExtractArchive.toLayer(
    Effect.gen(function* () {
      const client = yield* FilesClient;
      const transfers = yield* FileTransfers;
      return ({ unitId, ...payload }) =>
        transfers.run({ unitId, label: `Extracting ${nameOf(payload.archive)}` }, () =>
          client.files.extractArchive({ params: { unitId }, payload }).pipe(
            Effect.mapError(fileProblemOf),
            Effect.flatMap(({ operationId }) => followOperation(client, operationId)),
          ),
        );
    }),
  );
  static readonly layerLasting = lastingLayer(
    ExtractArchive,
    ExtractArchive.layer,
    ({ archive }) => ({
      done: `${nameOf(archive)} extracted`,
      refused: `Could not extract ${nameOf(archive)}`,
    }),
  );
}

const sourcesLabel = (paths: ReadonlyArray<string>) => {
  const [only, ...others] = paths;
  return only !== undefined && others.length === 0 ? nameOf(only) : `${paths.length} items`;
};

const UNSURE = fileProblem("It is unclear whether the archive was created", LOOK_FIRST, {
  unconfirmed: true,
});

export class CompressFiles extends Command.Service<CompressFiles>()("panel/CompressFiles", {
  args: { ...UnitRef, ...Files.ArchiveCompress.fields },
  /** Whether it was asked to stop, and had the archive in place first. */
  success: Schema.Boolean,
  error: FileProblem,
  invalidates: relistsFolders,
}) {
  static readonly layer = CompressFiles.toLayer(
    Effect.gen(function* () {
      const client = yield* FilesClient;
      const transfers = yield* FileTransfers;
      return ({ unitId, ...payload }) => {
        const label = `Compressing ${sourcesLabel(payload.sources)} into ${nameOf(payload.archive)}`;
        return transfers.run({ unitId, label, unsure: UNSURE }, (report, cancel) =>
          Effect.gen(function* () {
            const { operationId } = yield* client.files
              .compressArchive({ params: { unitId }, payload })
              .pipe(Effect.mapError(fileProblemOf));
            yield* followOperation(client, operationId, (progress) =>
              progress === undefined
                ? Effect.void
                : report(label, progress.total === 0 ? null : progress.done / progress.total),
            ).pipe(
              Effect.raceFirst(
                cancel.asked.pipe(
                  Effect.andThen(stopOperation(client, operationId)),
                  Effect.andThen(Effect.never),
                ),
              ),
            );
            yield* transfers.announce(unitId, [payload.archive]);
            return yield* cancel.isAsked;
          }),
        );
      };
    }),
  );
  static readonly layerLasting = lastingLayer(
    CompressFiles,
    CompressFiles.layer,
    ({ archive }) => ({
      done: `Created ${nameOf(archive)}`,
      refused: `Could not create ${nameOf(archive)}`,
    }),
  );
}

export class CancelTransfer extends Command.Service<CancelTransfer>()("panel/CancelTransfer", {
  args: UnitRef,
}) {
  static readonly layer = CancelTransfer.toLayer(
    Effect.map(
      FileTransfers,
      ({ cancel }) =>
        ({ unitId }) =>
          cancel(unitId),
    ),
  );
}

export class SetKeyPatch extends UiHttpApi.CommandService<SetKeyPatch>()("panel/SetKeyPatch", {
  ...contract,
  group: "storage",
  endpoint: "setKeyPatch",
  args: { ...UnitRef, ...Runtime.KeyPatchSet.fields },
  request: ({ unitId, ...payload }) => ({ params: { unitId }, payload }),
  invalidates: ({ unitId }) => [ListKeyPatches.entry({ params: { unitId } })],
}) {
  static readonly layerLasting = lastingLayer(SetKeyPatch, SetKeyPatch.layer, ({ target }) => ({
    done: `Managed keys of ${nameOf(target)} saved`,
    refused: `Could not save the managed keys of ${nameOf(target)}`,
  }));
}

export class RemoveKeyPatch extends UiHttpApi.CommandService<RemoveKeyPatch>()(
  "panel/RemoveKeyPatch",
  {
    ...contract,
    group: "storage",
    endpoint: "deleteKeyPatch",
    args: { ...UnitRef, target: Schema.String, revision: Runtime.KeyPatch.fields.revision },
    request: ({ unitId, ...query }) => ({ params: { unitId }, query }),
    invalidates: ({ unitId }) => [ListKeyPatches.entry({ params: { unitId } })],
  },
) {
  static readonly layerLasting = lastingLayer(
    RemoveKeyPatch,
    RemoveKeyPatch.layer,
    ({ target }) => ({
      done: `Managed keys of ${nameOf(target)} removed`,
      refused: `Could not remove the managed keys of ${nameOf(target)}`,
    }),
  );
}

export class RestartServer extends Command.Service<RestartServer>()("panel/RestartServer", {
  args: UnitRef,
  success: Schema.Void,
  error: FileProblem,
}) {
  static readonly layer = RestartServer.toLayer(
    Effect.map(
      ServerClient,
      ({ runtime }) =>
        (params) =>
          runtime.restartUnit({ params }).pipe(Effect.asVoid, Effect.mapError(fileProblemOf)),
    ),
  );
  static readonly layerLasting = lastingLayer(RestartServer, RestartServer.layer, () => ({
    done: "The server is restarting",
    refused: "Could not restart the server",
  }));
}

export const isCancelled = ({ code }: FileProblem) => code === CANCELLED;
