/**
 * A build's disks under `${volumesDir}/.builds`, on the volumes' filesystem so its project quotas
 * cap them: `scratch/<buildId>` (`/work` in fetch and build, gone with its build) and
 * `cache/<projectId>` (`/work/buildkit` in build, kept warm between a project's builds). Each
 * directory has its own quota project id from `build_quota`, committed before the kernel sees it
 * and released only once the directory is gone, so no directory ever carries a free id.
 */
import { FileMode, type Ids, Ownership } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import type { HostFsError, QuotaError, SymlinkRefused } from "#host/Errors.ts";
import { Host } from "#host/Host.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID } from "#host/Ownership.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import type { StoreFailure } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

/** Build directories' quota project ids start here; volumes' stay below (`0001_schema` checks both). */
export const FIRST_QUOTA_PROJECT = 2 ** 30;

const ROOT = ".builds";
const SCRATCH = `${ROOT}/scratch`;
const CACHE = `${ROOT}/cache`;
/** The cache's mountpoint inside the scratch: BuildKit's `--root`. */
export const CACHE_MOUNTPOINT = "buildkit";

const BYTES_PER_INODE = 16 * 1024;
const MIN_INODES = 1024;
const MiB = 1024 * 1024;
const LISTED = 10_000;

/** As volumes derive theirs, so zero-byte files cannot exhaust the filesystem's inodes. */
export const inodeCapOf = (capBytes: number) =>
  Math.max(MIN_INODES, Math.floor(capBytes / BYTES_PER_INODE));

/**
 * How close to its cap the kernel's count must be for a failed build to have run out of disk: a
 * write refused at the cap leaves at most one allocation's worth unused.
 */
const fullWithin = (cap: number, floor: number) => Math.max(floor, Math.floor(cap / 100));

const PRIVATE = FileMode.of({ owner: { r: true, w: true, x: true } });

export type DiskFailure = HostFsError | SymlinkRefused | QuotaError | StoreFailure | CommitFailure;

/** `hard` when the kernel caps the directory; `soft` where the volumes have no project quotas. */
type Capped = "hard" | "soft";

interface Shape {
  readonly scratchOf: (build: Ids.BuildId) => string;
  readonly cacheOf: (project: Ids.ProjectId) => string;
  /** Creates the build's scratch, owned by the builder with the cache's mountpoint inside, capped at `diskBytes`. */
  readonly prepareScratch: (
    build: Ids.BuildId,
    diskBytes: number,
  ) => Effect.Effect<Capped, DiskFailure>;
  /** Creates or keeps the project's build cache, capped at `diskBytes`. */
  readonly prepareCache: (
    project: Ids.ProjectId,
    diskBytes: number,
  ) => Effect.Effect<Capped, DiskFailure>;
  /** Whether the kernel holds the build's scratch or its project's cache at its cap. */
  readonly full: (
    build: Ids.BuildId,
    project: Ids.ProjectId,
  ) => Effect.Effect<boolean, DiskFailure>;
  /** Removes the build's scratch, then releases its quota id. */
  readonly removeScratch: (build: Ids.BuildId) => Effect.Effect<void, DiskFailure>;
  /** Empties the project's cache so its next build starts cold; its quota id stays the project's. */
  readonly dropCache: (project: Ids.ProjectId) => Effect.Effect<void, DiskFailure>;
  /** Removes scratch no open build uses and caches of deleted projects, releasing their ids. */
  readonly sweep: Effect.Effect<void, DiskFailure>;
}

export class BuildDisks extends Context.Service<BuildDisks, Shape>()("alloco/builds/BuildDisks") {}

export interface Options {
  readonly volumesDir: string;
  readonly usernsRemapOffset: number;
}

const QuotaRow = Schema.Struct({ owner_id: Schema.String, quota_project_id: Schema.Int });
const IdRow = Schema.Struct({ id: Schema.String });

const quotaOf = (owner: string) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT owner_id, quota_project_id FROM build_quota WHERE owner_id = ${owner}`.pipe(
      Rows.oneOption(QuotaRow),
      Effect.map(Option.map((row) => row.quota_project_id)),
    ),
  );

/** The owner's id, or the lowest free one from `FIRST_QUOTA_PROJECT`, recorded in the same commit. */
const allocate = Effect.fn("BuildDisks.allocate")(function* (owner: string) {
  const sql = yield* SqlClient.SqlClient;
  const held = yield* quotaOf(owner);
  if (Option.isSome(held)) return held.value;
  const taken = yield* sql`
    SELECT owner_id, quota_project_id FROM build_quota ORDER BY quota_project_id
  `.pipe(Rows.all(QuotaRow));
  let next = FIRST_QUOTA_PROJECT;
  for (const { quota_project_id: id } of taken) {
    if (id > next) break;
    if (id === next) next += 1;
  }
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    INSERT INTO build_quota (owner_id, quota_project_id, created_at) VALUES (${owner}, ${next}, ${now})
  `;
  return next;
});

const release = (owner: string) =>
  SqlClient.SqlClient.use((sql) => sql`DELETE FROM build_quota WHERE owner_id = ${owner}`);

/** Builds whose operation is still running or waiting for recovery: their scratch is in use. */
const openBuilds = SqlClient.SqlClient.use((sql) =>
  sql`
    SELECT b.id FROM build b JOIN operation o ON o.id = b.operation_id
    WHERE o.state IN ('running', 'needs_attention')
  `.pipe(Rows.all(IdRow)),
);

const liveProjects = SqlClient.SqlClient.use((sql) =>
  sql`SELECT id FROM project WHERE deleted_at IS NULL`.pipe(Rows.all(IdRow)),
);

const ownedRows = SqlClient.SqlClient.use((sql) =>
  sql`SELECT owner_id, quota_project_id FROM build_quota`.pipe(Rows.all(QuotaRow)),
);

const make = Effect.fn("BuildDisks.make")(function* (options: Options) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const volumesDir = options.volumesDir;
  const builder = {
    uid: Ownership.remapUid(Ownership.containerUid(1000), options.usernsRemapOffset),
    gid: Ownership.remapGid(Ownership.containerGid(1000), options.usernsRemapOffset),
    mode: PRIVATE,
  };
  const rootOnly = { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID, mode: PRIVATE };
  const scratchOf = (build: Ids.BuildId) => `${volumesDir}/${SCRATCH}/${build}`;
  const cacheOf = (project: Ids.ProjectId) => `${volumesDir}/${CACHE}/${project}`;

  const capped = Effect.fn("BuildDisks.capped")(function* (
    owner: string,
    dir: string,
    parent: string,
    diskBytes: number,
  ) {
    yield* host.ensureVolumeDir(`${volumesDir}/${ROOT}`, rootOnly);
    yield* host.ensureVolumeDir(`${volumesDir}/${parent}`, rootOnly);
    const projectId = yield* commits.commit(Effect.map(allocate(owner), (result) => ({ result })));
    yield* host.ensureVolumeDir(dir, builder);
    return yield* host
      .setVolumeQuota(dir, { projectId, bytesCap: diskBytes, inodesCap: inodeCapOf(diskBytes) })
      .pipe(
        Effect.as<Capped>("hard"),
        Effect.catchTags({
          QuotaUnavailable: (unavailable) =>
            Effect.as(
              Effect.logWarning("a build disk runs without a hard cap", unavailable.reason).pipe(
                Effect.annotateLogs({ dir }),
              ),
              "soft" as const,
            ),
        }),
      );
  });

  const prepareScratch: Shape["prepareScratch"] = (build, diskBytes) =>
    Effect.tap(capped(build, scratchOf(build), SCRATCH, diskBytes), () =>
      host.ensureVolumeDir(`${scratchOf(build)}/${CACHE_MOUNTPOINT}`, builder),
    );

  const prepareCache: Shape["prepareCache"] = (project, diskBytes) =>
    capped(project, cacheOf(project), CACHE, diskBytes);

  const atCap = Effect.fn("BuildDisks.atCap")(function* (owner: string, dir: string) {
    const id = yield* readDb.read(quotaOf(owner));
    if (Option.isNone(id)) return false;
    const usage = yield* host.getVolumeQuotaUsage(dir, id.value).pipe(Effect.option);
    if (Option.isNone(usage)) return false;
    const { bytesUsed, bytesCap, inodesUsed, inodesCap } = usage.value;
    return (
      (bytesCap > 0 && bytesUsed >= bytesCap - fullWithin(bytesCap, 4 * MiB)) ||
      (inodesCap > 0 && inodesUsed >= inodesCap - fullWithin(inodesCap, 16))
    );
  });

  const full: Shape["full"] = (build, project) =>
    Effect.map(
      Effect.all([atCap(build, scratchOf(build)), atCap(project, cacheOf(project))], {
        concurrency: 1,
      }),
      Arr.some((found) => found),
    );

  /** Removes `relPath` under the volumes directory, then the owner's row: never the reverse. */
  const removeThenRelease = Effect.fn("BuildDisks.removeThenRelease")(function* (
    owner: string,
    relPath: string,
  ) {
    yield* host.removeTreeAt(volumesDir, relPath);
    yield* commits.commit(Effect.as(release(owner), { result: undefined }));
  });

  const removeScratch: Shape["removeScratch"] = (build) =>
    removeThenRelease(build, `${SCRATCH}/${build}`);

  const dropCache: Shape["dropCache"] = (project) =>
    Effect.asVoid(host.removeTreeAt(volumesDir, `${CACHE}/${project}`));

  const listed = (relPath: string) =>
    Effect.map(host.listDir(volumesDir, relPath, { limit: LISTED }), (listing) =>
      listing._tag === "listed" ? Arr.map(listing.entries, (entry) => entry.name) : [],
    );

  const sweep: Shape["sweep"] = Effect.gen(function* () {
    const [scratches, caches] = yield* Effect.all([listed(SCRATCH), listed(CACHE)], {
      concurrency: 1,
    });
    const { open, live, rows } = yield* readDb.read(
      Effect.all({ open: openBuilds, live: liveProjects, rows: ownedRows }, { concurrency: 1 }),
    );
    const inUse = new Set<string>([
      ...Arr.map(open, (row) => row.id),
      ...Arr.map(live, (row) => row.id),
    ]);
    const unused = (owner: string) => !inUse.has(owner);
    // Directories go first and a failed removal stops the pass, so a row outlives its directory.
    for (const name of Arr.filter(scratches, unused)) {
      yield* host.removeTreeAt(volumesDir, `${SCRATCH}/${name}`);
    }
    for (const name of Arr.filter(caches, unused)) {
      yield* host.removeTreeAt(volumesDir, `${CACHE}/${name}`);
    }
    const released = Arr.filter(
      Arr.map(rows, (row) => row.owner_id),
      unused,
    );
    if (released.length === 0) return;
    yield* commits.commit(
      SqlClient.SqlClient.use((sql) =>
        Effect.as(sql`DELETE FROM build_quota WHERE ${sql.in("owner_id", released)}`, {
          result: undefined,
        }),
      ),
    );
  });

  return BuildDisks.of({
    scratchOf,
    cacheOf,
    prepareScratch,
    prepareCache,
    full,
    removeScratch,
    dropCache,
    sweep,
  });
});

export const layer = (options: Options) => Layer.effect(BuildDisks, make(options));
