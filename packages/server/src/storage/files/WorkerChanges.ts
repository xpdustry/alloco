/** Changes a worker makes. Each answers with its operation, and so does asking for it again. */
import { Access, Archives, type Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import type { Check } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type { StepDefinition } from "#ops/StepDefinitions.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { managedPathsIn } from "../ManagedFilePlacement.ts";
import { writersOf } from "../VolumeRows.ts";
import { VolumeWrites } from "../VolumeWrites.ts";
import { ARCHIVE_STEP, type ArchiveInput, HELPER_STEP, type HelperInput } from "./FileSteps.ts";
import {
  fileInTheWay,
  inPlace,
  type Located,
  notRoot,
  type PathAccess,
  refused,
  type Use,
} from "./PathAccess.ts";

/** One argument names them all, and the kernel limits its size. */
const MAX_SOURCE_BYTES = 64 * 1024;

const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

export const make = Effect.fn("Files.makeWorkerChanges")(function* (
  { checkBase, checkParent, locate }: PathAccess,
  image: string,
) {
  const host = yield* Host;
  const writes = yield* VolumeWrites;
  const readDb = yield* ReadDb;
  const operationRunner = yield* OperationRunner;

  const ownerOf = ({ directory, engineVolume, owner, volume }: Located) => ({
    volumeId: volume.id,
    engineVolume,
    directory,
    image,
    uid: owner.uid,
    gid: owner.gid,
    groupAdd: volume.shareGroupGid === null ? [] : [volume.shareGroupGid],
  });

  const submit = Effect.fn("Files.submitChange")(function* (
    principal: Principal,
    { unitId, volume }: Located,
    step: Extract<StepDefinition, { readonly tag: typeof HELPER_STEP | typeof ARCHIVE_STEP }>,
    request: unknown,
    options: {
      readonly locks?: ReadonlyArray<Locks.ResourceLockKey>;
      readonly requiredChecks?: ReadonlyArray<Check>;
      /** Where nothing may be yet. */
      readonly createOnly?: Located | undefined;
    } = {},
  ) {
    const key = Crypto.sha256Hex(canonicalJson(["files.helper", unitId, request]));
    const { createOnly, locks = [], requiredChecks } = options;
    return yield* operationRunner.submit<
      "files.write",
      never,
      Effect.Error<ReturnType<typeof checkBase>>
    >(
      principal,
      "files.write",
      { unit: unitId },
      {
        kind: "files.helper",
        scope: Access.unitScope(unitId),
        steps: [step],
        locks: [Locks.volumeLock(volume.id), ...locks],
        requiredChecks,
        refs: { requestKey: key },
      },
      createOnly &&
        ((submitted) =>
          writes.serialize(volume.id, (locked) =>
            checkBase(locked, createOnly, { createOnly: true }).pipe(
              inPlace(createOnly.path),
              Effect.andThen(submitted),
            ),
          )),
    );
  });

  /** An archive job holds the servers that write to the volume, so none starts meanwhile. */
  const submitArchive = Effect.fn("Files.submitArchive")(function* (
    principal: Principal,
    located: Located,
    job: Pick<ArchiveInput, "archive" | "shown">,
    request: unknown,
    createOnly?: Located,
  ) {
    const writers = yield* readDb.read(writersOf(located.volume.id));
    const locks = Arr.map(Arr.dedupe(Arr.map(writers, ({ unitId }) => unitId)), Locks.unitLock);
    const step = { tag: ARCHIVE_STEP, input: { ...ownerOf(located), ...job } } as const;
    return yield* submit(principal, located, step, request, { locks, createOnly });
  });

  const helperOf = (
    located: Located,
    helper: HelperInput["helper"],
    path: string,
    target: string,
  ) => {
    const mount = located.path.slice(0, located.path.length - located.relPath.length - 1);
    const input = { ...ownerOf(located), helper, shown: { path, target, mount } };
    return { tag: HELPER_STEP, input } as const;
  };

  const pair = Effect.fn("Files.pair")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    [from, fromUse]: readonly [string, Use],
    [to, toUse]: readonly [string, Use],
  ) {
    const [source, target] = yield* locate(principal, unit, (at) =>
      Effect.all([at(from, fromUse), at(to, toUse)], { concurrency: 1 }),
    );
    if (source.volume.id !== target.volume.id) {
      return yield* refused(to, "not in the same volume as the source");
    }
    yield* notRoot(source);
    yield* checkParent(source).pipe(inPlace(from));
    yield* checkParent(target).pipe(inPlace(to));
    return [source, target] as const;
  });

  const rename = Effect.fn("Files.rename")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    from: string,
    to: string,
  ) {
    const [source, target] = yield* pair(principal, unit, [from, "move"], [to, "change"]);
    yield* notRoot(target);
    const job = { job: "rename", from: source.relPath, to: target.relPath } as const;
    const step = helperOf(source, job, from, to);
    return yield* submit(principal, source, step, { op: "rename", from, to });
  });

  const remove = Effect.fn("Files.remove")(
    function* (principal: Principal, unit: Ids.UnitId, path: string) {
      const located = yield* locate(principal, unit, (at) => at(path));
      yield* notRoot(located);
      yield* checkParent(located);
      const step = helperOf(located, { job: "remove", path: located.relPath }, path, path);
      return yield* submit(
        principal,
        located,
        step,
        { op: "remove", path },
        { requiredChecks: [{ action: "files.remove", targets: { unit } }] },
      );
    },
    (effect, _principal, _unit, path) => inPlace(path)(effect),
  );

  const extractArchive = Effect.fn("Files.extractArchive")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    archive: string,
    into: string,
    replace: boolean,
  ) {
    const [source, target] = yield* pair(principal, unit, [archive, "read"], [into, "contents"]);
    yield* host.verifyNoSymlinkPath(target.directory, target.relPath).pipe(
      fileInTheWay(target, () => refused(into, "not a folder")),
      inPlace(into),
    );
    return yield* submitArchive(
      principal,
      source,
      {
        archive: {
          job: "extract",
          archive: source.relPath,
          into: target.relPath,
          shared: source.volume.shareGroupGid !== null,
          replace,
        },
        shown: { refusedPath: archive, archivePath: archive, landsIn: into },
      },
      { op: "extract", archive, into, replace },
    );
  });

  const compressArchive = Effect.fn("Files.compressArchive")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    from: ReadonlyArray<string>,
    archive: string,
    replace: boolean,
  ) {
    const paths = Arr.dedupe(from);
    if (!Arr.isReadonlyArrayNonEmpty(paths)) {
      return yield* refused(archive, "select at least one file or folder to compress");
    }
    const [sources, target] = yield* locate(principal, unit, (at) =>
      Effect.all(
        [Effect.forEach(paths, (path) => at(path, "contents"), { concurrency: 1 }), at(archive)],
        { concurrency: 1 },
      ),
    );
    const [source] = sources;
    const folder = folderOf(source.path);
    const managed = yield* readDb.read(managedPathsIn(source.volume.id));
    if (source.volume.id !== target.volume.id) {
      return yield* refused(archive, "not in the same volume as the source");
    }
    for (const each of sources) {
      yield* notRoot(each);
      if (each.volume.id !== source.volume.id || folderOf(each.path) !== folder) {
        return yield* refused(each.path, "not in the same folder as the others");
      }
      if (managed.includes(each.relPath)) {
        return yield* refused(each.path, "managed files are excluded from archives");
      }
      if (each.relPath === target.relPath) {
        return yield* refused(archive, "the archive would replace a file it contains");
      }
    }
    const names = Arr.map(sources, ({ relPath }) => relPath);
    if (Buffer.byteLength(canonicalJson(names)) > MAX_SOURCE_BYTES) {
      return yield* refused(folder, "too many items to name in one job. Compress their folder");
    }
    yield* notRoot(target);
    yield* checkParent(source).pipe(inPlace(source.path));
    yield* checkParent(target).pipe(inPlace(archive));
    const format = Archives.formatOf(archive);
    if (format === undefined) {
      return yield* refused(archive, `archives are packed as ${Archives.SUFFIXES.join(", ")}`);
    }
    return yield* submitArchive(
      principal,
      source,
      {
        archive: { job: "compress", sources: names, archive: target.relPath, format, replace },
        shown: {
          refusedPath: sources.length === 1 ? source.path : folder,
          archivePath: archive,
          landsIn: archive,
        },
      },
      { op: "compress", sources: paths, archive, replace },
      replace ? undefined : target,
    );
  });

  return { rename, remove, extractArchive, compressArchive };
});
