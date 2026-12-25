import { Access, Ids, OperationSteps, System } from "@alloco/contract";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { QuotaGuard, layer as QuotaGuardLayer } from "@alloco/runtime/host/QuotaGuard.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { SqlError } from "effect/sql";

import * as TestAccess from "#access/TestAccess.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { BuildDisks, FIRST_QUOTA_PROJECT, holdCache, layer as layerOf } from "./BuildDisks.ts";
import * as BuildRows from "./BuildRows.ts";
import { built, VOLUMES, world } from "./TestBuilds.ts";

const DISK = System.DEFAULT_BUILD_SETTINGS.diskBytes;

const startBuild = Effect.fn("startBuild")(function* (project: Ids.ProjectId) {
  const id = yield* built(project);
  const readDb = yield* ReadDb;
  const row = yield* readDb.read(BuildRows.rowOf(id));
  const context = { operationId: row.operation_id, stepIdx: 0, attempt: 1 };
  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    Effect.gen(function* () {
      yield* Journal.insertOperation({
        id: row.operation_id,
        kind: "build",
        actor: "system",
        scope: Access.projectScope(project),
        input: {},
        steps: [
          {
            tag: OperationSteps.BUILD.build,
            input: { buildId: id, limits: System.DEFAULT_BUILD_SETTINGS },
          },
        ],
        now: 0,
      });
      yield* Journal.markStepRunning(row.operation_id, 0, 0);
      yield* Locks.acquire(row.operation_id, [Locks.nodeBuildsLock], 0);
      return { result: undefined };
    }),
  );
  const hold = yield* readDb.read(holdCache(row, context));
  const release = commits.commit(
    Effect.as(Locks.releaseForOperation(row.operation_id), { result: undefined }),
  );
  return { hold, release, row, context };
});

const prepareCache = Effect.fn("prepareCache")(function* (
  disks: BuildDisks["Service"],
  project: Ids.ProjectId,
) {
  const { hold, release } = yield* startBuild(project);
  return yield* disks.prepareCache(hold, DISK).pipe(Effect.ensuring(Effect.orDie(release)));
});

const idOf = Effect.fn("idOf")(function* (owner: string) {
  const [row] =
    yield* TestAccess.select`SELECT quota_project_id FROM build_quota WHERE owner_id = ${owner}`;
  return row === undefined ? undefined : Number(row[0]);
});

/** Records `owner` as holding `id`, as a prepare that committed it would. */
const held = (owner: string, id: number) =>
  committed(
    (sql) => sql`
      INSERT INTO build_quota (owner_id, quota_project_id, created_at) VALUES (${owner}, ${id}, 0)
    `,
  );

/** What committing `statement` alone says, `ok` when it commits. */
const committed = Effect.fn("committed")(function* (
  statement: (sql: WriteSql["Service"]) => Effect.Effect<unknown, SqlError.SqlError>,
) {
  const commits = yield* CommitCoordinator;
  return yield* commits
    .commit(Effect.as(WriteSql.use(statement), { result: "ok" }))
    .pipe(Effect.catch((error) => Effect.succeed(String(error))));
});

/** A sweep's listing cut, small so a test fills a directory past it quickly. */
const LISTED = 50;

layer(TestStore.platform, { buildPerTest: true })("builds/BuildDisks", (it) => {
  it.effect("rejects a stale build attempt or released cache lock", () =>
    world(({ org }) =>
      Effect.gen(function* () {
        const disks = yield* BuildDisks;
        const readDb = yield* ReadDb;
        const project = yield* TestAccess.project(org, "web");
        const { hold, release, row, context } = yield* startBuild(project);
        // @ts-expect-error -- a project ID cannot prove ownership of the build lock.
        const raw = disks.prepareCache(project, DISK);
        assert.isTrue(Effect.isEffect(raw));
        const wrongAttempt = yield* Effect.flip(
          readDb.read(holdCache(row, { ...context, attempt: 2 })),
        );
        assert.strictEqual(wrongAttempt._tag, "StepFailed");
        yield* release;
        const stale = yield* Effect.flip(disks.prepareCache(hold, DISK));
        assert.strictEqual(stale._tag, "StepFailed");
        const allocation = yield* idOf(project);
        assert.isUndefined(allocation);
      }),
    ),
  );

  it.effect("gives each build directory the lowest free id from 2^30, freed only with it", () =>
    world(({ org }) =>
      Effect.gen(function* () {
        const disks = yield* BuildDisks;
        const host = yield* FakeHostControl;
        const [first, second, third] = [
          yield* Ids.make("bld"),
          yield* Ids.make("bld"),
          yield* Ids.make("bld"),
        ];
        const project = yield* TestAccess.project(org, "web");
        const capped = yield* disks.prepareScratch(first, DISK);
        assert.strictEqual(capped, "hard");
        yield* prepareCache(disks, project);
        yield* disks.prepareScratch(first, DISK);
        yield* disks.prepareScratch(second, DISK);
        assert.deepStrictEqual(
          [yield* idOf(first), yield* idOf(project), yield* idOf(second)],
          [FIRST_QUOTA_PROJECT, FIRST_QUOTA_PROJECT + 1, FIRST_QUOTA_PROJECT + 2],
          "a retried prepare keeps its id",
        );
        assert.strictEqual((yield* host.quotaOf(disks.scratchOf(first)))?.bytesCap, DISK);
        yield* disks.removeScratch(first);
        const entry = yield* host.entry(disks.scratchOf(first));
        assert.isUndefined(entry);
        const id = yield* idOf(first);
        assert.isUndefined(id);
        yield* disks.prepareScratch(third, DISK);
        const id2 = yield* idOf(third);
        assert.strictEqual(id2, FIRST_QUOTA_PROJECT, "a freed id is reused");
      }),
    ),
  );

  it.effect("keeps a directory's id while the directory stays, and its id across a retry", () =>
    world(() =>
      Effect.gen(function* () {
        const disks = yield* BuildDisks;
        const host = yield* FakeHostControl;
        const build = yield* Ids.make("bld");
        const scratch = disks.scratchOf(build);
        // The id commits before the kernel sees it: a prepare that fails after leaves it held.
        yield* host.failQuota(scratch, "EIO");
        const failed = yield* TestAccess.refusal(disks.prepareScratch(build, DISK));
        assert.strictEqual(failed, "QuotaError");
        const held = yield* idOf(build);
        assert.strictEqual(held, FIRST_QUOTA_PROJECT);
        yield* host.failQuota(scratch, undefined);
        yield* disks.prepareScratch(build, DISK);
        assert.strictEqual((yield* host.quotaOf(scratch))?.projectId, held);

        // A directory that could not go keeps its id, through removal and sweep alike.
        yield* host.failRemovals(VOLUMES, "EBUSY");
        const refused = yield* TestAccess.refusal(disks.removeScratch(build));
        assert.strictEqual(refused, "HostFsError");
        const sweepRefused = yield* TestAccess.refusal(disks.sweep);
        assert.strictEqual(sweepRefused, "HostFsError");
        const entry = yield* host.entry(scratch);
        assert.isDefined(entry);
        const id = yield* idOf(build);
        assert.strictEqual(id, held);
        yield* host.failRemovals(VOLUMES, undefined);
        yield* disks.sweep;
        const swept = yield* host.entry(scratch);
        assert.isUndefined(swept);
        const id2 = yield* idOf(build);
        assert.isUndefined(id2);
      }),
    ),
  );

  it.effect("keeps volumes' quota ids and builds' apart in the schema itself", () =>
    world(() =>
      Effect.gen(function* () {
        const build = yield* Ids.make("bld");
        const below = yield* committed(
          (sql) => sql`
            INSERT INTO build_quota (owner_id, quota_project_id, created_at)
            VALUES (${build}, ${FIRST_QUOTA_PROJECT - 1}, 0)
          `,
        );
        assert.include(below, "CHECK constraint failed");
        const volume = yield* committed(
          (sql) => sql`
            INSERT INTO volume_allocation (id, volume_id, directory, quota_project_id, created_at)
            VALUES ('val_x', 'vol_x', '/x', ${FIRST_QUOTA_PROJECT}, 0)
          `,
        );
        assert.include(volume, "CHECK constraint failed");
      }),
    ),
  );
  it.effect("keeps the id of a directory a writer refilled while it was removed", () =>
    world(() =>
      Effect.gen(function* () {
        const disks = yield* BuildDisks;
        const host = yield* FakeHostControl;
        const build = yield* Ids.make("bld");
        yield* disks.prepareScratch(build, DISK);
        const id = yield* idOf(build);
        yield* host.failRemovals(VOLUMES, "ENOTEMPTY");
        const kept = yield* TestAccess.refusal(disks.removeScratch(build));
        assert.strictEqual(kept, "HostFsError");
        const swept = yield* TestAccess.refusal(disks.sweep);
        assert.strictEqual(swept, "HostFsError");
        const still = yield* idOf(build);
        assert.strictEqual(still, id);
        yield* host.failRemovals(VOLUMES, undefined);
        yield* disks.removeScratch(build);
        const gone = yield* idOf(build);
        assert.isUndefined(gone);
      }),
    ),
  );

  it.effect("releases no id in a sweep whose listing stopped short", () =>
    world(() =>
      Effect.gen(function* () {
        const disks = yield* BuildDisks;
        const host = yield* FakeHostControl;
        const scratch = `${VOLUMES}/.builds/scratch`;
        // Past the listing's entries, a finished build's scratch and its id.
        const names = Arr.map(Arr.range(1, LISTED + 1), (n) => `bld_${String(n).padStart(5, "0")}`);
        yield* host.addDirectory(`${VOLUMES}/.builds`);
        yield* host.addDirectory(scratch);
        for (const name of names) yield* host.addDirectory(`${scratch}/${name}`);
        const last = names[names.length - 1] ?? "";
        const inserted = yield* held(last, FIRST_QUOTA_PROJECT);
        assert.strictEqual(inserted, "ok");
        yield* disks.sweep;
        const kept = yield* host.entry(`${scratch}/${last}`);
        assert.isDefined(kept, "past the cut, unseen");
        const id = yield* idOf(last);
        assert.strictEqual(id, FIRST_QUOTA_PROJECT, "its id stays with it");
        yield* disks.sweep;
        const gone = yield* host.entry(`${scratch}/${last}`);
        assert.isUndefined(gone);
        const released = yield* idOf(last);
        assert.isUndefined(released);
      }).pipe(Effect.provide(Layer.fresh(layerOf({ volumesDir: VOLUMES, listed: LISTED })))),
    ),
  );

  it.effect("starts a cache cold that was filled while nothing capped it", () =>
    world(({ org }) =>
      Effect.gen(function* () {
        const disks = yield* BuildDisks;
        const host = yield* FakeHostControl;
        const guard = yield* QuotaGuard;
        const denied = yield* TestAccess.project(org, "denied");
        const unavailable = yield* TestAccess.project(org, "unavailable");
        yield* guard.settle(false);
        const first = yield* prepareCache(disks, denied);
        yield* guard.settle(true);
        yield* host.setQuotaUnavailable("mounted without prjquota");
        const second = yield* prepareCache(disks, unavailable);
        assert.deepStrictEqual([first, second], ["soft", "soft"]);
        // What a build makes in a directory without a project id inherits none.
        yield* host.addFile(`${disks.cacheOf(denied)}/uncounted`);
        yield* host.addFile(`${disks.cacheOf(unavailable)}/uncounted`);
        yield* host.setQuotaUnavailable(undefined);
        for (const project of [denied, unavailable]) {
          const capped = yield* prepareCache(disks, project);
          assert.strictEqual(capped, "hard");
          const left = yield* host.entry(`${disks.cacheOf(project)}/uncounted`);
          assert.isUndefined(left, "the kernel would have counted none of it");
          const quota = yield* host.quotaOf(disks.cacheOf(project));
          assert.deepStrictEqual([quota?.projectId, quota?.bytesCap], [yield* idOf(project), DISK]);
          // Made under the id, the next build's files are counted: the cache stays.
          yield* host.addFile(`${disks.cacheOf(project)}/counted`);
          yield* prepareCache(disks, project);
          const kept = yield* host.entry(`${disks.cacheOf(project)}/counted`);
          assert.isDefined(kept);
        }
      }),
    ),
  );

  it.effect("prepares no build directory before the seccomp guard has answered", () =>
    world(({ org }) =>
      Effect.gen(function* () {
        const project = yield* TestAccess.project(org, "web");
        const warm = yield* Effect.flatMap(BuildDisks, (disks) => prepareCache(disks, project));
        assert.strictEqual(warm, "hard");
        // A node whose first probe failed before its verdict: neither allowed nor denied.
        const unanswered = Layer.provide(
          Layer.fresh(layerOf({ volumesDir: VOLUMES })),
          Layer.fresh(QuotaGuardLayer),
        );
        const refused = yield* Effect.flatMap(BuildDisks, (disks) =>
          prepareCache(disks, project),
        ).pipe(Effect.provide(unanswered), Effect.flip);
        assert.strictEqual(refused._tag, "StepFailed");
        const cacheId = yield* idOf(project);
        assert.isDefined(cacheId, "the warm cache keeps its id, and its cap");
      }),
    ),
  );

  it.effect("caps no build directory without the seccomp guard, and drops one capped before", () =>
    world(({ org }) =>
      Effect.gen(function* () {
        const disks = yield* BuildDisks;
        const host = yield* FakeHostControl;
        const guard = yield* QuotaGuard;
        const project = yield* TestAccess.project(org, "web");
        const capped = yield* prepareCache(disks, project);
        assert.strictEqual(capped, "hard");
        yield* host.addFile(`${disks.cacheOf(project)}/warm`);
        yield* guard.settle(false);
        // Another tenant's files could be moved into the cache's predictable id.
        const uncapped = yield* prepareCache(disks, project);
        assert.strictEqual(uncapped, "soft");
        const warm = yield* host.entry(`${disks.cacheOf(project)}/warm`);
        assert.isUndefined(warm);
        const cacheId = yield* idOf(project);
        assert.isUndefined(cacheId);
        const build = yield* Ids.make("bld");
        const scratch = yield* disks.prepareScratch(build, DISK);
        assert.strictEqual(scratch, "soft");
        const scratchId = yield* idOf(build);
        assert.isUndefined(scratchId);
        const quota = yield* host.quotaOf(disks.scratchOf(build));
        assert.isUndefined(quota);
        const full = yield* disks.scratchFull(build);
        assert.isUndefined(full, "no cap, no word from the kernel");
      }),
    ),
  );
});
