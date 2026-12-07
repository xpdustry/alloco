/**
 * Worker-backed Files mutations (renames, removals, archives).
 *
 * Each runs in an offline contained `file-helper` worker as the volume's owner, scheduled through
 * the operation runner under the volume's lock.
 */
import { Access, type Ids } from "@alloco/contract";
import { Archives } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as Str from "effect/String";

import type { RunOptions } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Host } from "#host/Host.ts";
import type * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as Steps from "#ops/Steps.ts";
import { Conflict } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";

import {
  FilesExist,
  FilesHelperFailed,
  FilesNotFound,
  FilesOverDiskLimit,
  FilesPathRefused,
} from "../Errors.ts";
import { ownershipIn } from "../VolumeOwnership.ts";
import { writersOf } from "../VolumeRows.ts";
import * as Managed from "./Managed.ts";
import {
  fileInTheWay,
  inPlace,
  type Located,
  notRoot,
  type PathAccess,
  pinned,
  refused,
  type Use,
} from "./PathAccess.ts";
import {
  ARCHIVE_STEP,
  type ArchiveInput,
  type ArchiveJob,
  ArchiveOutcome,
  HELPER_STEP,
  type HelperInput,
  HelperResult,
} from "./WorkerSteps.ts";

const mountOf = (located: Located) =>
  located.relPath === ""
    ? located.path
    : located.path.slice(0, located.path.length - located.relPath.length - 1);

/** Matches the worker's `/v` mount prefix so error output can be rewritten to the container path. */
const VOLUME_PATH = /(^|[\s'"`(])\/v(?=[/\s'"`):]|$)/gmu;

export const inContainer = (output: string, mount: string) =>
  output.replaceAll(VOLUME_PATH, (_, before: string) => `${before}${mount}`);

const said = (output: string) =>
  Str.trim(
    Arr.join(
      Arr.filter(
        Str.split(output, "\n"),
        (line) => !Str.startsWith(AllocoWorker.RESULT_PREFIX)(Str.trim(line)),
      ),
      "\n",
    ),
  );

export const helperVerdict = (
  result: HelperResult,
  paths: { readonly path: string; readonly target: string; readonly mount: string },
): Effect.Effect<void, Conflict | FilesNotFound | FilesPathRefused | FilesHelperFailed> => {
  const verdict = Option.getOrUndefined(AllocoWorker.resultOf(result.output));
  if (verdict?.status === "ok" && result.exitCode === 0) return Effect.void;
  if (verdict?.status === "refused") {
    if (verdict.exists === true) {
      return Conflict.make({ code: "already_exists", detail: `${paths.target} already exists.` });
    }
    if (verdict.missing === true) return FilesNotFound.make({ path: paths.path });
    return FilesPathRefused.make({ path: paths.path, reason: verdict.detail ?? "refused" });
  }
  const printed = said(result.output);
  const detail = Arr.filter([verdict?.detail ?? "", printed], Str.isNonEmpty);
  return FilesHelperFailed.make({
    exitCode: result.exitCode,
    detail: inContainer(
      detail.length === 0 ? `exit ${result.exitCode}` : Arr.join(detail, "\n"),
      paths.mount,
    ),
  });
};

export const archiveRefusal = (
  volumeId: Ids.VolumeId,
  outcome: ArchiveOutcome,
  paths: {
    readonly refusedPath: string;
    readonly archivePath: string;
    readonly landsIn: string;
  },
): FilesOverDiskLimit | FilesPathRefused | FilesExist | FilesHelperFailed | undefined => {
  switch (outcome.outcome) {
    case "ok":
      return undefined;
    case "over_limit": {
      const { outcome: _, ...over } = outcome;
      return FilesOverDiskLimit.make({ volumeId, ...over });
    }
    case "refused":
      return FilesPathRefused.make({ path: paths.refusedPath, reason: outcome.detail });
    case "exists":
      return FilesExist.make({ path: paths.landsIn, entries: outcome.entries });
    case "symlinked":
      return FilesPathRefused.make({
        path: paths.archivePath,
        reason: "it passes through a symbolic link",
      });
    case "failed":
      return FilesHelperFailed.make({
        exitCode: outcome.exitCode,
        detail: Str.trim(outcome.output),
      });
  }
};

/**
 * Decodes step `index` output from a finished helper operation. Returns a generic error to the
 * caller and logs the details internally so node internals do not leak.
 */
export const finishedState = <S, SI>(
  record: Journal.OperationRecord,
  index: number,
  schema: Schema.Codec<S, SI>,
): Effect.Effect<S, FilesHelperFailed> => {
  const noResult = (reason: string) =>
    Effect.andThen(
      Effect.logWarning("file helper operation has no result", record.id, reason),
      FilesHelperFailed.make({
        exitCode: -1,
        detail: `file helper operation ${record.id} has no result`,
      }),
    );
  const step = record.steps[index];
  if (record.state !== "done" || step === undefined) {
    return noResult(record.error ?? record.state);
  }
  return Steps.stateOf(schema)(step).pipe(
    Effect.catchTags({ StepFailed: (failed) => noResult(failed.message) }),
    Effect.flatMap(
      Option.match({ onNone: () => noResult("nothing recorded"), onSome: Effect.succeed }),
    ),
  );
};

export const make = Effect.fn("Files.makeWorkerChanges")(function* (
  access: PathAccess,
  images: { readonly workerImage: string },
) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const operationRunner = yield* OperationRunner;
  const { locate, checkParent, checkBase } = access;

  const ownerOf = (located: Located, image: string) => ({
    volumeId: located.volume.id,
    engineVolume: located.engineVolume,
    directory: located.directory,
    image,
    uid: located.owner.uid,
    gid: located.owner.gid,
    groupAdd: located.volume.shareGroupGid === null ? [] : [located.volume.shareGroupGid],
  });

  const run = Effect.fn("Files.workerRun")(function* (
    principal: Principal,
    located: Located,
    step: { readonly tag: string; readonly input: unknown },
    locks: ReadonlyArray<Locks.ResourceLockKey>,
    request: unknown,
    runOptions: RunOptions | undefined,
  ) {
    const id = yield* operationRunner.submit(
      principal,
      "files.write",
      { unit: located.unitId },
      {
        kind: "files.helper",
        scope: Access.unitScope(located.unitId),
        steps: [step],
        locks,
        request,
      },
      runOptions,
    );
    return yield* operationRunner.awaitOperation(id);
  });

  const helper = Effect.fn("Files.helperRun")(function* (
    principal: Principal,
    located: Located,
    job: HelperInput["helper"],
    paths: { readonly path: string; readonly target: string },
    request: unknown,
    runOptions: RunOptions | undefined,
  ) {
    const input: HelperInput = { ...ownerOf(located, images.workerImage), helper: job };
    const record = yield* run(
      principal,
      located,
      { tag: HELPER_STEP, input },
      [Locks.volumeLock(located.volume.id)],
      request,
      runOptions,
    );
    const result = yield* finishedState(record, 0, HelperResult);
    yield* host.invalidateDiskUsageCache(located.directory);
    yield* helperVerdict(result, { ...paths, mount: mountOf(located) });
  });

  const archive = Effect.fn("Files.archiveRun")(function* (
    principal: Principal,
    located: Located,
    job: ArchiveJob,
    paths: { readonly refusedPath: string; readonly archivePath: string; readonly landsIn: string },
    request: unknown,
    runOptions: RunOptions | undefined,
  ) {
    const writers = yield* readDb.read(writersOf(located.volume.id));
    const units = Arr.dedupe(Arr.map(writers, (writer) => writer.unitId));
    const locks = [Locks.volumeLock(located.volume.id), ...Arr.map(units, Locks.unitLock)];
    const input: ArchiveInput = {
      ...ownerOf(located, images.workerImage),
      archive: job,
    };
    const record = yield* run(
      principal,
      located,
      { tag: ARCHIVE_STEP, input },
      locks,
      request,
      runOptions,
    );
    const outcome = yield* finishedState(record, 0, ArchiveOutcome);
    const failure = archiveRefusal(located.volume.id, outcome, paths);
    if (failure !== undefined) return yield* failure;
    yield* host.invalidateDiskUsageCache(located.directory);
  });

  const pair = Effect.fn("Files.pair")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    from: string,
    to: string,
    uses: readonly [Use, Use],
  ) {
    const [source, target] = yield* locate(principal, unit, [from, to], uses);
    if (source === undefined || target === undefined) return yield* Effect.die("two paths resolve");
    if (source.volume.id !== target.volume.id) {
      return yield* refused(to, "not in the same volume as the source");
    }
    yield* checkParent(source).pipe(inPlace(source.path));
    yield* checkParent(target).pipe(inPlace(target.path));
    return [source, target] as const;
  });

  const rename = Effect.fn("Files.rename")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    from: string,
    to: string,
    runOptions?: RunOptions,
  ) {
    // Moving a managed file makes it readable under the new name, so require read+change access.
    const [source, target] = yield* pair(principal, unit, from, to, ["move", "change"]);
    yield* notRoot(source);
    yield* notRoot(target);
    yield* helper(
      principal,
      source,
      { job: "rename", from: source.relPath, to: target.relPath },
      { path: from, target: to },
      { op: "rename", from, to },
      pinned(runOptions, { op: "rename", from, to }),
    );
  });

  const remove = Effect.fn("Files.remove")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    runOptions?: RunOptions,
  ) {
    const [located] = yield* locate(principal, unit, [path]);
    if (located === undefined) return yield* Effect.die("one path resolves");
    yield* notRoot(located);
    yield* checkParent(located);
    yield* helper(
      principal,
      located,
      { job: "remove", path: located.relPath },
      { path, target: path },
      { op: "remove", path },
      pinned(runOptions, { op: "remove", path }),
    );
  });

  const extractArchive = Effect.fn("Files.extractArchive")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    archivePath: string,
    into: string,
    replace: boolean,
    runOptions?: RunOptions,
  ) {
    const [source, target] = yield* pair(principal, unit, archivePath, into, ["read", "contents"]);
    yield* notRoot(source);
    if (target.relPath !== "") {
      yield* host.verifyNoSymlinkPath(target.directory, target.relPath).pipe(
        fileInTheWay(target, () => refused(target.path, "not a folder")),
        inPlace(target.path),
      );
    }
    yield* archive(
      principal,
      source,
      {
        job: "extract",
        archive: source.relPath,
        into: target.relPath,
        shared: ownershipIn(source.volume, source.owner, 0).shared,
        replace,
      },
      { refusedPath: source.path, archivePath: source.path, landsIn: into },
      { op: "extract", archive: archivePath, into, replace },
      pinned(runOptions, { op: "extract", archive: archivePath, into, replace: String(replace) }),
    );
  });

  const compressArchive = Effect.fn("Files.compressArchive")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    from: string,
    archivePath: string,
    replace: boolean,
    runOptions?: RunOptions,
  ) {
    const [source, target] = yield* pair(principal, unit, from, archivePath, [
      "contents",
      "change",
    ]);
    yield* notRoot(source);
    yield* notRoot(target);
    const managed = yield* readDb.read(Managed.managedIn(source.volume.id));
    if (Arr.some(managed, (path) => path.relPath === source.relPath)) {
      return yield* refused(from, "managed files are excluded from archives");
    }
    if (!replace) yield* checkBase(target, { createOnly: true });
    const format = Archives.formatOf(target.path);
    if (format === undefined) {
      return yield* refused(
        target.path,
        `archives are packed as ${Arr.join(Archives.SUFFIXES, ", ")}`,
      );
    }
    yield* archive(
      principal,
      source,
      { job: "compress", source: source.relPath, archive: target.relPath, format, replace },
      { refusedPath: source.path, archivePath: target.path, landsIn: archivePath },
      { op: "compress", source: from, archive: archivePath, replace },
      pinned(runOptions, {
        op: "compress",
        source: from,
        archive: archivePath,
        replace: String(replace),
      }),
    );
  });

  return { rename, remove, extractArchive, compressArchive };
});
