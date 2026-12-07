import { Ids, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { SqlClient, type SqlError } from "effect/sql";

import * as TestAccess from "#access/TestAccess.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import { BuildDisks, FIRST_QUOTA_PROJECT } from "./BuildDisks.ts";
import { VOLUMES, world } from "./TestBuilds.ts";

const DISK = System.DEFAULT_BUILD_SETTINGS.diskBytes;

const idOf = Effect.fn("idOf")(function* (owner: string) {
  const [row] =
    yield* TestAccess.select`SELECT quota_project_id FROM build_quota WHERE owner_id = ${owner}`;
  return row === undefined ? undefined : Number(row[0]);
});

/** What committing `statement` alone says, `ok` when it commits. */
const committed = Effect.fn("committed")(function* (
  statement: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError>,
) {
  const commits = yield* CommitCoordinator;
  return yield* commits
    .commit(Effect.as(SqlClient.SqlClient.use(statement), { result: "ok" }))
    .pipe(Effect.catch((error) => Effect.succeed(String(error))));
});

layer(TestStore.platform, { buildPerTest: true })("builds/BuildDisks", (it) => {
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
        yield* disks.prepareCache(project, DISK);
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
});
