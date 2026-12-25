/**
 * Worker-backed Files mutations (renames, removals, archives).
 *
 * Each runs in an offline contained `file-helper` worker as the volume's owner, scheduled through
 * the operation runner under the volume's lock. Callers get the operation at once and follow it:
 * a large extract outlasts any HTTP request. Repeating a request while its operation runs answers
 * with that operation.
 */
import { Access, Archives, type Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql";

import type { Check } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Locks from "#ops/Locks.ts";
import * as Repeats from "#ops/OperationRepeats.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type { StepDefinition } from "#ops/StepDefinitions.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { ownershipIn } from "../VolumeOwnership.ts";
import { writersOf } from "../VolumeRows.ts";
import { VolumeWrites } from "../VolumeWrites.ts";
import type { ArchivePaths } from "./FileWorkerVerdicts.ts";
import * as Managed from "./ManagedFileRules.ts";
import {
  fileInTheWay,
  inPlace,
  type Located,
  notRoot,
  type PathAccess,
  refused,
  type Use,
} from "./PathAccess.ts";
import {
  ARCHIVE_STEP,
  type ArchiveInput,
  type ArchiveJob,
  HELPER_STEP,
  type HelperInput,
} from "./WorkerSteps.ts";

const mountOf = (located: Located) =>
  located.relPath === ""
    ? located.path
    : located.path.slice(0, located.path.length - located.relPath.length - 1);

/** The kernel caps one argument at 128 KiB, and the job names the volume's managed files too. */
const MAX_SOURCE_BYTES = 64 * 1024;

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

export const make = Effect.fn("Files.makeWorkerChanges")(function* (
  access: PathAccess,
  images: { readonly workerImage: string },
) {
  const host = yield* Host;
  const writes = yield* VolumeWrites;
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
    step: Extract<StepDefinition, { readonly tag: typeof HELPER_STEP | typeof ARCHIVE_STEP }>,
    locks: ReadonlyArray<Locks.ResourceLockKey>,
    request: unknown,
    requiredChecks?: ReadonlyArray<Check>,
    createOnly?: Located,
  ) {
    const key = Crypto.sha256Hex(canonicalJson(["files.helper", located.unitId, request]));
    return yield* operationRunner
      .submit<
        "files.write",
        Repeats.AlreadyRunning | SqlError.SqlError,
        Effect.Error<ReturnType<typeof checkBase>>
      >(
        principal,
        "files.write",
        { unit: located.unitId },
        {
          kind: "files.helper",
          scope: Access.unitScope(located.unitId),
          steps: [step],
          locks,
          requiredChecks,
          refs: { requestKey: key },
          beforeInsert: () => Repeats.answerRepeat(key),
        },
        createOnly === undefined
          ? undefined
          : (submit) =>
              writes.serialize(located.volume.id, (locked) =>
                Effect.andThen(checkBase(locked, createOnly, { createOnly: true }), submit),
              ),
      )
      .pipe(Repeats.orRunning);
  });

  const helper = Effect.fn("Files.helperRun")(function* (
    principal: Principal,
    located: Located,
    job: HelperInput["helper"],
    paths: { readonly path: string; readonly target: string },
    request: unknown,
    requiredChecks?: ReadonlyArray<Check>,
  ) {
    const input: HelperInput = {
      ...ownerOf(located, images.workerImage),
      helper: job,
      shown: { ...paths, mount: mountOf(located) },
    };
    return yield* run(
      principal,
      located,
      { tag: HELPER_STEP, input },
      [Locks.volumeLock(located.volume.id)],
      request,
      requiredChecks,
    );
  });

  const archive = Effect.fn("Files.archiveRun")(function* (
    principal: Principal,
    located: Located,
    job: ArchiveJob,
    paths: ArchivePaths,
    request: unknown,
    createOnly?: Located,
  ) {
    const writers = yield* readDb.read(writersOf(located.volume.id));
    const units = Arr.dedupe(Arr.map(writers, (writer) => writer.unitId));
    const locks = [Locks.volumeLock(located.volume.id), ...Arr.map(units, Locks.unitLock)];
    const input: ArchiveInput = {
      ...ownerOf(located, images.workerImage),
      archive: job,
      shown: paths,
    };
    return yield* run(
      principal,
      located,
      { tag: ARCHIVE_STEP, input },
      locks,
      request,
      undefined,
      createOnly,
    );
  });

  const pair = Effect.fn("Files.pair")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    from: string,
    to: string,
    uses: readonly [Use, Use],
  ) {
    const [source, target] = yield* locate(principal, unit, (at) =>
      Effect.all([at(from, uses[0]), at(to, uses[1])], { concurrency: 1 }),
    );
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
  ) {
    // Moving a managed file makes it readable under the new name, so require read+change access.
    const [source, target] = yield* pair(principal, unit, from, to, ["move", "change"]);
    yield* notRoot(source);
    yield* notRoot(target);
    return yield* helper(
      principal,
      source,
      { job: "rename", from: source.relPath, to: target.relPath },
      { path: from, target: to },
      { op: "rename", from, to },
    );
  });

  const remove = Effect.fn("Files.remove")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
  ) {
    const located = yield* locate(principal, unit, (at) => at(path));
    yield* notRoot(located);
    yield* checkParent(located);
    return yield* helper(
      principal,
      located,
      { job: "remove", path: located.relPath },
      { path, target: path },
      { op: "remove", path },
      [{ action: "files.remove", targets: { unit } }],
    );
  });

  const extractArchive = Effect.fn("Files.extractArchive")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    archivePath: string,
    into: string,
    replace: boolean,
  ) {
    const [source, target] = yield* pair(principal, unit, archivePath, into, ["read", "contents"]);
    yield* notRoot(source);
    if (target.relPath !== "") {
      yield* host.verifyNoSymlinkPath(target.directory, target.relPath).pipe(
        fileInTheWay(target, () => refused(target.path, "not a folder")),
        inPlace(target.path),
      );
    }
    return yield* archive(
      principal,
      source,
      {
        job: "extract",
        archive: source.relPath,
        into: target.relPath,
        shared: ownershipIn(source.volume, source.owner).shared,
        replace,
      },
      { refusedPath: source.path, archivePath: source.path, landsIn: into },
      { op: "extract", archive: archivePath, into, replace },
    );
  });

  const compressArchive = Effect.fn("Files.compressArchive")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    from: ReadonlyArray<string>,
    archivePath: string,
    replace: boolean,
  ) {
    const paths = Arr.dedupe(from);
    if (!Arr.isReadonlyArrayNonEmpty(paths)) {
      return yield* refused(archivePath, "select at least one file or folder to compress");
    }
    const [sources, target] = yield* locate(principal, unit, (at) =>
      Effect.all(
        [
          Effect.forEach(paths, (path) => at(path, "contents"), { concurrency: 1 }),
          at(archivePath),
        ],
        { concurrency: 1 },
      ),
    );
    const [source] = sources;
    const folder = parentOf(source.path);
    const managed = yield* readDb.read(Managed.managedIn(source.volume.id));
    if (source.volume.id !== target.volume.id) {
      return yield* refused(archivePath, "not in the same volume as the source");
    }
    for (const each of sources) {
      yield* notRoot(each);
      if (each.volume.id !== source.volume.id || parentOf(each.path) !== folder) {
        return yield* refused(each.path, "not in the same folder as the others");
      }
      if (Arr.some(managed, (path) => path.relPath === each.relPath)) {
        return yield* refused(each.path, "managed files are excluded from archives");
      }
      if (each.relPath === target.relPath) {
        return yield* refused(archivePath, "the archive would replace a file it contains");
      }
    }
    const names = Arr.map(sources, (each) => each.relPath);
    if (Buffer.byteLength(canonicalJson(names)) > MAX_SOURCE_BYTES) {
      return yield* refused(folder, "too many items to name in one job. Compress their folder");
    }
    yield* checkParent(source).pipe(inPlace(source.path));
    yield* checkParent(target).pipe(inPlace(target.path));
    yield* notRoot(target);
    const format = Archives.formatOf(target.path);
    if (format === undefined) {
      return yield* refused(
        target.path,
        `archives are packed as ${Arr.join(Archives.SUFFIXES, ", ")}`,
      );
    }
    return yield* archive(
      principal,
      source,
      { job: "compress", sources: names, archive: target.relPath, format, replace },
      {
        refusedPath: sources.length === 1 ? source.path : folder,
        archivePath: target.path,
        landsIn: archivePath,
      },
      { op: "compress", sources: paths, archive: archivePath, replace },
      replace ? undefined : target,
    );
  });

  return { rename, remove, extractArchive, compressArchive };
});
