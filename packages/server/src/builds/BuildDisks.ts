/**
 * A build's disks under `${volumesDir}/.builds`, on the volumes' filesystem so its project quotas
 * cap them: `scratch/<buildId>` (`/work` in fetch and build) goes with its build, and
 * `cache/<projectId>` (`/work/buildkit` in build) stays warm between a project's builds.
 * `pipes/<buildId>` is the host's own: the FIFO in it carries the built image to the engine.
 */
import { FileMode, Ids, Ownership } from "@alloco/contract";
import { sha256Bytes } from "@alloco/core/crypto/Crypto.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HostFsError } from "@alloco/runtime/host/HostErrors.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID } from "@alloco/runtime/host/Ownership.ts";
import { FIRST_PROJECT, inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Num from "effect/Number";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { StepFailed } from "#ops/OperationErrors.ts";
import { PRIVATE_DIRECTORY } from "#store/Preflight.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

const ROOT = ".builds";
const SCRATCH = `${ROOT}/scratch`;
const CACHE = `${ROOT}/cache`;
const PIPES = `${ROOT}/pipes`;
/** The cache's mountpoint inside the scratch: BuildKit's `--root`. */
export const CACHE_MOUNTPOINT = "buildkit";
const LISTED = 10_000;

/** What a project's cache keeps between builds. */
export const keptBytesOf = (diskBytes: number) => Math.floor(diskBytes / 4);

const SHARED = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});
const ROOT_ONLY = { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID, mode: PRIVATE_DIRECTORY };
const BUILDER = {
  uid: Ownership.diskUid(Ownership.containerUid(1000)),
  gid: Ownership.diskGid(Ownership.containerGid(1000)),
  mode: PRIVATE_DIRECTORY,
};

/** One build runs at a time, so every scratch shares the last quota project ID of builds. */
const SCRATCH_QUOTA = FIRST_PROJECT.rootfs - 1;

/** Too many IDs for two projects of one node to meet, and if they did they would share a cap. */
const cacheQuotaOf = (project: Ids.ProjectId) =>
  FIRST_PROJECT.build +
  (Buffer.from(sha256Bytes(project)).readUInt32BE() % (SCRATCH_QUOTA - FIRST_PROJECT.build));

const isProject = Schema.is(Ids.ProjectId);

const liveProjects = ReadSql.use((sql) =>
  sql`SELECT id FROM project WHERE deleted_at IS NULL`.pipe(Rows.ids),
);

export interface Options {
  readonly volumesDir: string;
}

const make = Effect.fn("BuildDisks.make")(function* ({ volumesDir }: Options) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const guard = yield* QuotaGuard;
  const at = (path: string) => `${volumesDir}/${path}`;
  const scratchOf = (build: Ids.BuildId) => at(`${SCRATCH}/${build}`);
  const cacheOf = (project: Ids.ProjectId) => at(`${CACHE}/${project}`);
  const pipeOf = (build: Ids.BuildId) => at(`${PIPES}/${build}`);

  const openPipe = Effect.fn("BuildDisks.openPipe")(function* (build: Ids.BuildId) {
    yield* host.ensureVolumeDir(at(ROOT), ROOT_ONLY);
    yield* host.ensureVolumeDir(at(PIPES), ROOT_ONLY);
    yield* host.ensureVolumeDir(pipeOf(build), { ...ROOT_ONLY, mode: SHARED });
    return yield* host.openPipe(`${pipeOf(build)}/image`, BUILDER);
  });

  const remove = Effect.fn("BuildDisks.remove")(function* (path: string) {
    if ((yield* host.removePath(volumesDir, path)) !== "kept") return;
    return yield* HostFsError.make({
      operation: "remove",
      path: at(path),
      detail: "something wrote into it while it was removed",
    });
  });

  const removeScratch = (build: Ids.BuildId) =>
    Effect.andThen(remove(`${PIPES}/${build}`), remove(`${SCRATCH}/${build}`));

  const dropCache = (project: Ids.ProjectId) => remove(`${CACHE}/${project}`);

  const bytesIn = (dir: string) =>
    host.getVolumeProject(dir).pipe(
      Effect.flatMap(({ projectId }) => host.getVolumeQuotaUsage(dir, projectId)),
      Effect.map(({ bytesUsed }) => bytesUsed),
      Effect.orElseSucceed(() => 0),
    );

  /**
   * Drops the cache of a builder killed before it could trim it, if the kernel counts more than
   * twice what a trim keeps: BuildKit's own count is lower.
   */
  const dropUntrimmed = Effect.fn("BuildDisks.dropUntrimmed")(function* (
    project: Ids.ProjectId,
    diskBytes: number,
  ) {
    if (!(yield* guard.hardQuotasAllowed)) return;
    const used = yield* bytesIn(cacheOf(project));
    if (used > 2 * keptBytesOf(diskBytes)) yield* dropCache(project);
  });

  /** Makes the directory for the builder and caps it, emptied when the cap would not hold it. */
  const prepare = Effect.fn("BuildDisks.prepare")(function* (
    parent: typeof SCRATCH | typeof CACHE,
    name: string,
    projectId: number,
    diskBytes: number,
  ) {
    const path = `${parent}/${name}`;
    const dir = at(path);
    const allowed = yield* guard.firstVerdict;
    if (Option.isNone(allowed)) {
      return yield* StepFailed.make({
        reason:
          "The node has not finished checking whether it can cap build disks. Try again once Node › Health has run.",
      });
    }
    yield* host.ensureVolumeDir(at(ROOT), ROOT_ONLY);
    yield* host.ensureVolumeDir(at(parent), ROOT_ONLY);
    const carried = yield* Effect.option(host.getVolumeProject(dir));
    const expected = allowed.value ? projectId : 0;
    // The kernel counts only what was made under the directory's own project ID.
    if (Option.exists(carried, (attr) => attr.projectId !== expected)) yield* remove(path);
    if (!allowed.value) {
      yield* host.ensureVolumeDir(dir, BUILDER);
      return yield* Effect.logWarning("Git builds run without a disk cap: quotas are off");
    }
    const caps = { projectId, bytesCap: diskBytes, inodesCap: inodeCapOf(diskBytes) };
    const cap = Effect.andThen(
      host.ensureVolumeDir(dir, BUILDER),
      host.setVolumeQuota(dir, caps).pipe(
        Effect.as(true),
        Effect.catchTags({
          QuotaUnavailable: ({ reason }) =>
            Effect.as(Effect.logWarning(`Git builds run without a disk cap: ${reason}`), false),
        }),
      ),
    );
    if (!(yield* cap)) return;
    const used = yield* host.getVolumeQuotaUsage(dir, projectId);
    const isFull = used.bytesUsed >= caps.bytesCap * 0.99 || used.inodesUsed >= caps.inodesCap;
    if (isFull) yield* Effect.andThen(remove(path), cap);
  });

  /** Only for the build that holds the node's build slot: scratch left by any other one goes. */
  const prepareScratch = Effect.fn("BuildDisks.prepareScratch")(function* (
    build: Ids.BuildId,
    diskBytes: number,
  ) {
    yield* remove(SCRATCH);
    yield* remove(PIPES);
    yield* prepare(SCRATCH, build, SCRATCH_QUOTA, diskBytes);
    yield* host.ensureVolumeDir(`${scratchOf(build)}/${CACHE_MOUNTPOINT}`, BUILDER);
  });

  const prepareCache = (project: Ids.ProjectId, diskBytes: number) =>
    prepare(CACHE, project, cacheQuotaOf(project), diskBytes);

  const caches = Effect.map(host.listDir(volumesDir, CACHE, { limit: LISTED }), (listing) =>
    listing._tag === "listed"
      ? Arr.filter(
          Arr.map(listing.entries, ({ name }) => name),
          isProject,
        )
      : [],
  );

  /** What the kernel counts in every project's cache, `None` where it does not count them. */
  const cacheBytes = Effect.gen(function* () {
    if (!(yield* guard.hardQuotasAllowed)) return Option.none<number>();
    const projects = yield* caches;
    const used = yield* Effect.forEach(projects, (project) => bytesIn(cacheOf(project)), {
      concurrency: 1,
    });
    return Option.some(Num.sumAll(used));
  }).pipe(Effect.orElseSucceed(() => Option.none<number>()));

  /** Removes the caches of deleted projects. */
  const sweep = Effect.gen(function* () {
    const found = yield* caches;
    const rows = yield* readDb.read(liveProjects);
    const live = new Set(Arr.map(rows, ({ id }) => id));
    const gone = Arr.filter(found, (project) => !live.has(project));
    yield* Effect.forEach(gone, dropCache, { concurrency: 1, discard: true });
  });

  return {
    scratchOf,
    cacheOf,
    pipeOf,
    openPipe,
    prepareScratch,
    prepareCache,
    removeScratch,
    dropCache,
    dropUntrimmed,
    clearCaches: remove(CACHE),
    cacheBytes,
    sweep,
  };
});

export class BuildDisks extends Context.Service<BuildDisks>()("alloco/builds/BuildDisks", {
  make,
}) {}

export const layer = (options: Options) => Layer.effect(BuildDisks, make(options));
