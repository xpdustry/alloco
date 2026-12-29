import { Ids } from "@alloco/contract";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { FIRST_PROJECT } from "@alloco/runtime/host/ProjectQuota.ts";
import * as QuotaGuard from "@alloco/runtime/host/QuotaGuard.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as TestAccess from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BuildDisks from "./BuildDisks.ts";

const VOLUMES = "/srv/alloco/volumes";
const GiB = 1024 ** 3;

/** Runs `test` over disks whose quota guard answered `allowed`, or has not answered. */
const world = <A, E, R>(
  test: (disks: BuildDisks.BuildDisks["Service"], org: Ids.OrgId) => Effect.Effect<A, E, R>,
  allowed?: boolean,
) =>
  TestAccess.world(({ org }) =>
    Effect.gen(function* () {
      yield* (yield* FakeHostControl).addDirectory(VOLUMES);
      const disks = yield* BuildDisks.BuildDisks;
      return yield* test(disks, org);
    }).pipe(
      Effect.provide(
        BuildDisks.layer({ volumesDir: VOLUMES }).pipe(
          Layer.provideMerge(allowed === undefined ? Layer.empty : QuotaGuard.settled(allowed)),
          Layer.provideMerge(QuotaGuard.layer),
          Layer.provideMerge(FakeHost.layer),
        ),
      ),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("builds/BuildDisks", (it) => {
  it.effect("caps the scratch and each project's cache apart, below every other quota", () =>
    world(
      (disks, org) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const build = yield* Ids.make("bld");
          const stale = yield* Ids.make("bld");
          const project = yield* TestAccess.project(org, "web");
          const other = yield* TestAccess.project(org, "other");
          yield* disks.prepareScratch(stale, GiB);
          yield* disks.prepareScratch(build, 2 * GiB);
          yield* disks.prepareCache(project, 2 * GiB);
          yield* disks.prepareCache(other, 2 * GiB);
          const left = yield* host.entry(disks.scratchOf(stale));
          assert.isUndefined(left, "a crashed build's scratch goes before the next build");
          const quotas = yield* Effect.forEach(
            [disks.scratchOf(build), disks.cacheOf(project), disks.cacheOf(other)],
            (dir) => host.quotaOf(dir),
            { concurrency: 1 },
          );
          const ids = quotas.map((quota) => quota?.projectId ?? 0);
          assert.strictEqual(new Set(ids).size, 3);
          for (const id of ids) {
            assert.isAtLeast(id, FIRST_PROJECT.build);
            assert.isBelow(id, FIRST_PROJECT.rootfs);
          }
          assert.deepStrictEqual(
            quotas.map((quota) => quota?.bytesCap),
            [2 * GiB, 2 * GiB, 2 * GiB],
          );
        }),
      true,
    ),
  );

  it.effect("starts a cache cold that the kernel does not count, or that fills its cap", () =>
    world(
      (disks, org) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const project = yield* TestAccess.project(org, "web");
          const cache = disks.cacheOf(project);
          const isWarm = Effect.map(host.entry(`${cache}/kept`), (entry) => entry !== undefined);
          const prepared = (diskBytes: number) =>
            Effect.andThen(disks.prepareCache(project, diskBytes), isWarm);
          yield* host.addDirectory(cache);
          yield* host.addFile(`${cache}/kept`);
          const uncounted = yield* prepared(4 * GiB);
          assert.isFalse(uncounted, "filled while nothing capped it");
          yield* host.addFile(`${cache}/kept`);
          yield* host.setUsage(cache, { bytesUsed: GiB, inodesUsed: 9 });
          const counted = yield* prepared(4 * GiB);
          assert.isTrue(counted);
          const lowered = yield* prepared(GiB);
          assert.isFalse(lowered, "the cap was lowered below it");
        }),
      true,
    ),
  );

  it.effect("waits for the quota guard's answer, and caps nothing once it says no", () =>
    Effect.gen(function* () {
      yield* world((disks, org) =>
        Effect.gen(function* () {
          const project = yield* TestAccess.project(org, "web");
          const refused = yield* Effect.flip(disks.prepareCache(project, GiB));
          assert.include(refused.message, "has not finished checking");
        }),
      );
      yield* world(
        (disks, org) =>
          Effect.gen(function* () {
            const host = yield* FakeHostControl;
            const project = yield* TestAccess.project(org, "web");
            yield* disks.prepareCache(project, GiB);
            const cache = yield* host.entry(disks.cacheOf(project));
            assert.isDefined(cache);
            const quota = yield* host.quotaOf(disks.cacheOf(project));
            assert.isUndefined(quota);
          }),
        false,
      );
    }),
  );

  it.effect("sweeps the caches of deleted projects alone", () =>
    world(
      (disks, org) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const project = yield* TestAccess.project(org, "web");
          const gone = yield* Ids.make("prj");
          yield* disks.prepareCache(project, GiB);
          yield* disks.prepareCache(gone, GiB);
          yield* disks.sweep;
          const kept = yield* host.entry(disks.cacheOf(project));
          assert.isDefined(kept);
          const swept = yield* host.entry(disks.cacheOf(gone));
          assert.isUndefined(swept);
        }),
      true,
    ),
  );
});
