/**
 * A build's disks under `${volumesDir}/.builds`, on the volumes' filesystem so its project quotas
 * cap them: `scratch/<buildId>` (`/work` in fetch and build, gone with its build) and
 * `cache/<projectId>` (`/work/buildkit` in build, kept warm between a project's builds). Each
 * directory has its own quota project id from `build_quota`, committed before the kernel sees it
 * and released only once the directory is gone, so no directory ever carries a free id.
 * `pipes/<buildId>` is the host's own: the FIFO in it carries the built image to the engine.
 */
import { FileMode, Ids, OperationSteps, Ownership } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import {
  HostFsError,
  type QuotaError,
  type SymlinkRefused,
} from "@alloco/runtime/host/HostErrors.ts";
import type { Pipe, QuotaUsage } from "@alloco/runtime/host/HostResults.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID } from "@alloco/runtime/host/Ownership.ts";
import { FIRST_PROJECT, inodeCapOf, lowestFree } from "@alloco/runtime/host/ProjectQuota.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Num from "effect/Number";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { nodeBuildsLock } from "#ops/Locks.ts";
import { StepFailed } from "#ops/OperationErrors.ts";
import type { StepContext } from "#ops/StepDefinitions.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import type * as BuildRows from "./BuildRows.ts";

/** Build directories' quota project ids start here; volumes' stay below (`0037_baseline` checks both). */
export const FIRST_QUOTA_PROJECT = FIRST_PROJECT.build;

const ROOT = ".builds";
const SCRATCH = `${ROOT}/scratch`;
const CACHE = `${ROOT}/cache`;
const PIPES = `${ROOT}/pipes`;
const PIPE = "image";
/** The cache's mountpoint inside the scratch: BuildKit's `--root`. */
export const CACHE_MOUNTPOINT = "buildkit";

const MiB = 1024 * 1024;
const LISTED = 10_000;

/** What a project's build cache keeps between builds: a quarter of the build disk. */
export const keptBytesOf = (diskBytes: number) => Math.floor(diskBytes / 4);

/**
 * What the kernel may count in a cache its builder trimmed: BuildKit trims by its own records'
 * sizes, and the kernel also counts its databases and every file's whole blocks.
 */
const trimmedWithin = (diskBytes: number) => 2 * keptBytesOf(diskBytes);

/** Which of a directory's caps the kernel holds it at: its bytes or its files. */
export type Limit = "bytes" | "files";

/**
 * How close to its cap the kernel's count must be for a directory to be full: a write refused at
 * the cap leaves at most one allocation's worth unused.
 */
const fullWithin = (cap: number, floor: number) => Math.max(floor, Math.floor(cap / 100));

const limitHit = (
  usage: Pick<QuotaUsage, "bytesUsed" | "inodesUsed">,
  caps: Pick<QuotaUsage, "bytesCap" | "inodesCap">,
): Limit | undefined => {
  if (caps.bytesCap > 0 && usage.bytesUsed >= caps.bytesCap - fullWithin(caps.bytesCap, 4 * MiB))
    return "bytes";
  if (caps.inodesCap > 0 && usage.inodesUsed >= caps.inodesCap - fullWithin(caps.inodesCap, 16))
    return "files";
  return undefined;
};

const PRIVATE = FileMode.of({ owner: { r: true, w: true, x: true } });
const SHARED = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});

export type DiskFailure = HostFsError | SymlinkRefused | QuotaError | StoreFailure | CommitFailure;

/** `hard` when the kernel caps the directory; `soft` where it cannot or must not. */
type Capped = "hard" | "soft";

const CacheOwner = Schema.Struct({ project_id: Ids.ProjectId });

const cacheOwner = (
  { id, operation_id, project_id }: Pick<BuildRows.Row, "id" | "operation_id" | "project_id">,
  { operationId, stepIdx, attempt }: Pick<StepContext, "operationId" | "stepIdx" | "attempt">,
) =>
  ReadSql.use((sql) =>
    sql`
      SELECT b.project_id FROM build b
      JOIN operation_lock l ON l.operation_id = b.operation_id
      JOIN operation_step s ON s.operation_id = b.operation_id
      WHERE b.id = ${id} AND b.operation_id = ${operation_id} AND b.project_id = ${project_id}
        AND b.outcome IS NULL AND l.resource_key = ${nodeBuildsLock}
        AND s.operation_id = ${operationId} AND s.idx = ${stepIdx} AND s.attempts = ${attempt}
        AND s.tag = ${OperationSteps.BUILD.build} AND s.state = 'running'
        AND s.checkpoint_json ->> '$.state.attempt' IS NOT s.attempts
        AND s.checkpoint_json ->> '$.worker' IS NULL
    `.pipe(
      Rows.oneOr(CacheOwner, () =>
        StepFailed.make({
          reason: `Build ${id} cannot prepare its cache outside its locked build attempt.`,
        }),
      ),
      Effect.map((row) => row.project_id),
    ),
  );

class BuildCacheHold {
  readonly #project: ReturnType<typeof cacheOwner>;

  constructor(project: ReturnType<typeof cacheOwner>) {
    this.#project = project;
  }

  get project() {
    return this.#project;
  }
}

export const holdCache = (...args: Parameters<typeof cacheOwner>) => {
  const project = cacheOwner(...args);
  return Effect.as(project, new BuildCacheHold(project));
};

interface Shape {
  readonly scratchOf: (build: Ids.BuildId) => string;
  readonly cacheOf: (project: Ids.ProjectId) => string;
  /** The directory whose `image` FIFO the build's builder writes its image into. */
  readonly pipeOf: (build: Ids.BuildId) => string;
  readonly openPipe: (
    build: Ids.BuildId,
  ) => Effect.Effect<Pipe, HostFsError | SymlinkRefused, Scope.Scope>;
  /** Creates the build's scratch, owned by the builder with the cache's mountpoint inside, capped at `diskBytes`. */
  readonly prepareScratch: (
    build: Ids.BuildId,
    diskBytes: number,
  ) => Effect.Effect<Capped, DiskFailure | StepFailed>;
  readonly prepareCache: (
    hold: BuildCacheHold,
    diskBytes: number,
  ) => Effect.Effect<Capped, DiskFailure | StepFailed>;
  /** Which cap, if any, the kernel holds the build's scratch at. */
  readonly scratchFull: (build: Ids.BuildId) => Effect.Effect<Limit | undefined, DiskFailure>;
  /** Which cap, if any, the kernel holds the project's cache at. */
  readonly cacheFull: (project: Ids.ProjectId) => Effect.Effect<Limit | undefined, DiskFailure>;
  /** Removes the build's pipe and scratch, then releases the scratch's quota id. */
  readonly removeScratch: (build: Ids.BuildId) => Effect.Effect<void, DiskFailure>;
  /** Empties the project's cache so its next build starts cold; its quota id stays the project's. */
  readonly dropCache: (project: Ids.ProjectId) => Effect.Effect<void, DiskFailure>;
  readonly clearCaches: Effect.Effect<void, DiskFailure>;
  /**
   * Empties the project's cache unless the kernel counts it as a trimmed one: for a builder that
   * ended without trimming it, or where nothing says whether it did.
   */
  readonly trimCache: (
    project: Ids.ProjectId,
    diskBytes: number,
  ) => Effect.Effect<void, DiskFailure>;
  /** What the kernel counts in every project's cache, `None` where it does not count them. */
  readonly cacheBytes: Effect.Effect<Option.Option<number>, StoreFailure>;
  /** Removes scratch no open build uses and caches of deleted projects, releasing their ids. */
  readonly sweep: Effect.Effect<void, DiskFailure>;
}

export class BuildDisks extends Context.Service<BuildDisks, Shape>()("alloco/builds/BuildDisks") {}

export interface Options {
  readonly volumesDir: string;
  /** How many entries a sweep reads of each directory; what lies past them waits for a later one. */
  readonly listed?: number;
}

const QuotaRow = Schema.Struct({ owner_id: Schema.String, quota_project_id: Schema.Int });
const IdRow = Schema.Struct({ id: Schema.String });

const isProject = Schema.is(Ids.ProjectId);

const quotaOf = (owner: string) =>
  ReadSql.use((sql) =>
    sql`SELECT owner_id, quota_project_id FROM build_quota WHERE owner_id = ${owner}`.pipe(
      Rows.oneOption(QuotaRow),
      Effect.map(Option.map((row) => row.quota_project_id)),
    ),
  );

/** The owner's id, or the lowest free one from `FIRST_QUOTA_PROJECT`, recorded in the same commit. */
const allocate = Effect.fn("BuildDisks.allocate")(function* (owner: string) {
  const sql = yield* WriteSql;
  const held = yield* quotaOf(owner);
  if (Option.isSome(held)) return held.value;
  const taken = yield* sql`
    SELECT owner_id, quota_project_id FROM build_quota ORDER BY quota_project_id
  `.pipe(Rows.all(QuotaRow));
  const next = lowestFree(
    taken.map((row) => row.quota_project_id),
    FIRST_QUOTA_PROJECT,
  );
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    INSERT INTO build_quota (owner_id, quota_project_id, created_at) VALUES (${owner}, ${next}, ${now})
  `;
  return next;
});

interface Carried {
  readonly owner: string;
  readonly projectId: number;
}

const OWNER = /^(?:bld|prj)_/u;

/**
 * The quota project id each build directory under `volumesDir` carries, by the owner it is named
 * after: what `build_quota` has to say, whatever a restored database remembers.
 */
export const quotaProjectsIn = Effect.fn("BuildDisks.quotaProjectsIn")(function* (
  volumesDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  const carried: Array<Carried> = [];
  for (const parent of [SCRATCH, CACHE]) {
    const dir = `${volumesDir}/${parent}`;
    if (!(yield* fs.exists(dir))) continue;
    const names = yield* fs.readDirectory(dir);
    for (const owner of Arr.filter(names, (name) => OWNER.test(name))) {
      const attr = yield* host.getVolumeProject(`${dir}/${owner}`).pipe(Effect.option);
      if (Option.isSome(attr) && attr.value.projectId >= FIRST_QUOTA_PROJECT) {
        carried.push({ owner, projectId: attr.value.projectId });
      }
    }
  }
  return carried;
});

/** Makes each directory's id its owner's again, taking it from whichever row held it. */
export const adoptQuotaProjects = (carried: ReadonlyArray<Carried>, now: number) =>
  WriteSql.use((sql) =>
    Effect.forEach(
      carried,
      ({ owner, projectId }) =>
        Effect.andThen(
          sql`DELETE FROM build_quota WHERE owner_id = ${owner} OR quota_project_id = ${projectId}`,
          sql`
            INSERT INTO build_quota (owner_id, quota_project_id, created_at)
            VALUES (${owner}, ${projectId}, ${now})
          `,
        ),
      { concurrency: 1, discard: true },
    ),
  );

const release = (owners: ReadonlyArray<string>) =>
  WriteSql.use((sql) => sql`DELETE FROM build_quota WHERE ${sql.in("owner_id", owners)}`);

/** Builds whose operation is still running or waiting for recovery: their scratch is in use. */
const openBuilds = ReadSql.use((sql) =>
  sql`
    SELECT b.id FROM build b JOIN operation o ON o.id = b.operation_id
    WHERE o.state IN ('running', 'needs_attention')
  `.pipe(Rows.all(IdRow)),
);

const liveProjects = ReadSql.use((sql) =>
  sql`SELECT id FROM project WHERE deleted_at IS NULL`.pipe(Rows.all(IdRow)),
);

const ownedRows = ReadSql.use((sql) =>
  sql`SELECT owner_id, quota_project_id FROM build_quota`.pipe(Rows.all(QuotaRow)),
);

const UNCAPPED = "Git builds run without a disk cap";

const make = Effect.fn("BuildDisks.make")(function* (options: Options) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const guard = yield* QuotaGuard;
  const volumesDir = options.volumesDir;
  const builder = {
    uid: Ownership.diskUid(Ownership.containerUid(1000)),
    gid: Ownership.diskGid(Ownership.containerGid(1000)),
    mode: PRIVATE,
  };
  const rootOnly = { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID, mode: PRIVATE };
  const scratchPath = (build: Ids.BuildId) => `${SCRATCH}/${build}`;
  const cachePath = (project: Ids.ProjectId) => `${CACHE}/${project}`;
  const scratchOf = (build: Ids.BuildId) => `${volumesDir}/${scratchPath(build)}`;
  const cacheOf = (project: Ids.ProjectId) => `${volumesDir}/${cachePath(project)}`;
  const pipePath = (build: Ids.BuildId) => `${PIPES}/${build}`;
  const pipeOf = (build: Ids.BuildId) => `${volumesDir}/${pipePath(build)}`;

  const openPipe: Shape["openPipe"] = Effect.fn("BuildDisks.openPipe")(function* (build) {
    yield* host.ensureVolumeDir(`${volumesDir}/${ROOT}`, rootOnly);
    yield* host.ensureVolumeDir(`${volumesDir}/${PIPES}`, rootOnly);
    yield* host.ensureVolumeDir(pipeOf(build), { ...rootOnly, mode: SHARED });
    return yield* host.openPipe(`${pipeOf(build)}/${PIPE}`, builder);
  });

  /** Removes `relPath` under the volumes directory, failing if a writer kept it. */
  const remove = Effect.fn("BuildDisks.remove")(function* (relPath: string) {
    const removal = yield* host.removeTreeAt(volumesDir, relPath);
    if (removal === "kept") {
      return yield* HostFsError.make({
        operation: "remove",
        path: `${volumesDir}/${relPath}`,
        detail: "something wrote into it while it was removed",
      });
    }
  });

  /** Removes the directory, then the owner's row: never the reverse. */
  const removeThenRelease = Effect.fn("BuildDisks.removeThenRelease")(function* (
    owner: string,
    relPath: string,
  ) {
    yield* remove(relPath);
    yield* commits.commit(Effect.as(release([owner]), { result: undefined }));
  });

  const uncapped = (dir: string, reason: string) =>
    Effect.as(
      Effect.logWarning(`${UNCAPPED}: ${reason}`).pipe(Effect.annotateLogs({ dir })),
      "soft" as const,
    );

  const usageOf = (dir: string, projectId: number) =>
    host.getVolumeQuotaUsage(dir, projectId).pipe(Effect.option);

  const holdsEntries = (relPath: string) =>
    Effect.map(
      host.listDir(volumesDir, relPath, { limit: 1 }),
      (listing) => listing._tag === "listed" && listing.entries.length > 0,
    );

  const capped = Effect.fn("BuildDisks.capped")(function* (
    parent: typeof SCRATCH | typeof CACHE,
    owner: string,
    diskBytes: number,
  ) {
    const relPath = `${parent}/${owner}`;
    const dir = `${volumesDir}/${relPath}`;
    yield* host.ensureVolumeDir(`${volumesDir}/${ROOT}`, rootOnly);
    yield* host.ensureVolumeDir(`${volumesDir}/${parent}`, rootOnly);
    const allowed = yield* guard.firstVerdict;
    if (Option.isNone(allowed)) {
      return yield* StepFailed.make({
        reason:
          "The node has not finished checking whether it can cap build disks. Try again once Node › Health has run.",
      });
    }
    if (!allowed.value) {
      // A directory capped before carries a quota id others' files could be moved into.
      const held = yield* readDb.read(quotaOf(owner));
      if (Option.isSome(held)) yield* removeThenRelease(owner, relPath);
      yield* host.ensureVolumeDir(dir, builder);
      return yield* uncapped(dir, "hard project quotas are off");
    }
    const projectId = yield* commits.commit(Effect.map(allocate(owner), (result) => ({ result })));
    const caps = { bytesCap: diskBytes, inodesCap: inodeCapOf(diskBytes) };
    const cap = host
      .setVolumeQuota(dir, { projectId, ...caps })
      .pipe(
        Effect.as<Capped>("hard"),
        Effect.catchTags({ QuotaUnavailable: (unavailable) => uncapped(dir, unavailable.reason) }),
      );
    const startCold = Effect.andThen(remove(relPath), host.ensureVolumeDir(dir, builder));
    yield* host.ensureVolumeDir(dir, builder);
    const usage = yield* usageOf(dir, projectId);
    const full = Option.isSome(usage) && limitHit(usage.value, caps) !== undefined;
    if (full) yield* startCold;
    // Only what is made under a directory's project id inherits it: the kernel would count and cap
    // nothing of what an uncapped build left behind.
    const carried = yield* host.getVolumeProject(dir).pipe(Effect.option);
    const uncounted =
      !full &&
      Option.exists(carried, (attr) => attr.projectId !== projectId) &&
      (yield* holdsEntries(relPath));
    const applied = yield* cap;
    if (applied === "soft" || !uncounted) return applied;
    yield* startCold;
    return yield* cap;
  });

  const prepareScratch: Shape["prepareScratch"] = (build, diskBytes) =>
    Effect.tap(capped(SCRATCH, build, diskBytes), () =>
      host.ensureVolumeDir(`${scratchOf(build)}/${CACHE_MOUNTPOINT}`, builder),
    );

  const prepareCache: Shape["prepareCache"] = Effect.fn("BuildDisks.prepareCache")(
    function* (hold, diskBytes) {
      const project = yield* readDb.read(hold.project);
      return yield* capped(CACHE, project, diskBytes);
    },
  );

  const usageNow = Effect.fn("BuildDisks.usageNow")(function* (owner: string, dir: string) {
    const id = yield* readDb.read(quotaOf(owner));
    return Option.isNone(id) ? Option.none<QuotaUsage>() : yield* usageOf(dir, id.value);
  });

  const fullness = (owner: string, dir: string) =>
    Effect.map(usageNow(owner, dir), (usage) =>
      Option.isNone(usage) ? undefined : limitHit(usage.value, usage.value),
    );

  const scratchFull: Shape["scratchFull"] = (build) => fullness(build, scratchOf(build));

  const cacheFull: Shape["cacheFull"] = (project) => fullness(project, cacheOf(project));

  const removeScratch: Shape["removeScratch"] = (build) =>
    Effect.andThen(remove(pipePath(build)), removeThenRelease(build, scratchPath(build)));

  const dropCache: Shape["dropCache"] = (project) => remove(cachePath(project));

  const trimCache: Shape["trimCache"] = Effect.fn("BuildDisks.trimCache")(
    function* (project, diskBytes) {
      const usage = yield* usageNow(project, cacheOf(project));
      if (Option.isSome(usage) && usage.value.bytesUsed <= trimmedWithin(diskBytes)) return;
      yield* dropCache(project);
    },
  );

  const cacheBytes: Shape["cacheBytes"] = Effect.gen(function* () {
    const verdict = yield* guard.verdict;
    if (!Option.getOrElse(verdict, () => false)) return Option.none();
    const rows = yield* readDb.read(ownedRows);
    const owners = Arr.filter(rows, ({ owner_id }) => isProject(owner_id));
    const used = yield* Effect.forEach(
      owners,
      (row) => usageOf(`${volumesDir}/${CACHE}/${row.owner_id}`, row.quota_project_id),
      { concurrency: 1 },
    );
    return Option.some(Num.sumAll(Arr.map(Arr.getSomes(used), ({ bytesUsed }) => bytesUsed)));
  }).pipe(Effect.withSpan("BuildDisks.cacheBytes"));

  const listed = (relPath: string) =>
    Effect.map(host.listDir(volumesDir, relPath, { limit: options.listed ?? LISTED }), (listing) =>
      listing._tag === "listed"
        ? {
            names: Arr.map(listing.entries, (entry) => entry.name),
            truncated: listing.truncated,
          }
        : { names: [], truncated: false },
    );

  const clearCaches: Shape["clearCaches"] = Effect.flatMap(listed(CACHE), ({ names }) =>
    Effect.forEach(Arr.filter(names, isProject), dropCache, { concurrency: 1, discard: true }),
  );

  const sweep: Shape["sweep"] = Effect.gen(function* () {
    const [scratches, caches, pipes] = yield* Effect.all(
      [listed(SCRATCH), listed(CACHE), listed(PIPES)],
      { concurrency: 1 },
    );
    const { open, live, rows } = yield* readDb.read(
      Effect.all({ open: openBuilds, live: liveProjects, rows: ownedRows }, { concurrency: 1 }),
    );
    const inUse = new Set<string>([
      ...Arr.map(open, (row) => row.id),
      ...Arr.map(live, (row) => row.id),
    ]);
    const unused = (owner: string) => !inUse.has(owner);
    // Directories go first and a failed removal stops the pass, so a row outlives its directory.
    for (const name of Arr.filter(scratches.names, unused)) {
      yield* remove(`${SCRATCH}/${name}`);
    }
    for (const name of Arr.filter(caches.names, unused)) {
      yield* remove(`${CACHE}/${name}`);
    }
    for (const name of Arr.filter(pipes.names, unused)) {
      yield* remove(`${PIPES}/${name}`);
    }
    // Past a truncated listing, an unused row's directory may still be on disk.
    if (scratches.truncated || caches.truncated) return;
    const released = Arr.filter(
      Arr.map(rows, (row) => row.owner_id),
      unused,
    );
    if (released.length === 0) return;
    yield* commits.commit(Effect.as(release(released), { result: undefined }));
  });

  return BuildDisks.of({
    scratchOf,
    cacheOf,
    pipeOf,
    openPipe,
    prepareScratch,
    prepareCache,
    scratchFull,
    cacheFull,
    removeScratch,
    dropCache,
    clearCaches,
    trimCache,
    cacheBytes,
    sweep,
  });
});

export const layer = (options: Options) => Layer.effect(BuildDisks, make(options));
