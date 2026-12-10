/**
 * Volume rules at their edges: who may mount a volume another server owns, what keeps a volume
 * from being deleted, and when a volume counts as over its cap.
 */
import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { Host } from "#host/Host.ts";
import * as ProjectQuota from "#host/ProjectQuota.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import { MiB, onNode } from "./TestFiles.ts";
import * as VolumeMounts from "./VolumeMounts.ts";
import * as Volumes from "./Volumes.ts";

const write = <A, E>(statement: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(Effect.as(statement, { result: undefined })),
  );

/** The tag a change ends with, or `ok`. */
const outcomeOf = <A, E extends { readonly _tag: string }, R>(change: Effect.Effect<A, E, R>) =>
  Effect.match(change, { onFailure: (error) => error._tag, onSuccess: () => "ok" });

const inCommit = <A, E>(change: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(change.pipe(Effect.map((result) => ({ result })))),
  );

layer(TestStore.platform, { buildPerTest: true })("Volume rules", (it) => {
  const users = [
    { name: "its owner", user: { uid: 1000, gid: 1000 }, outcome: "ok" },
    {
      name: "its owner's uid in another group",
      user: { uid: 1000, gid: 1001 },
      outcome: "conflict",
    },
    {
      name: "another uid in its owner's group",
      user: { uid: 1001, gid: 1000 },
      outcome: "conflict",
    },
  ] as const;

  it.effect.each(users)("lets $name mount an exclusive volume, and run over one, or not", (row) =>
    onNode(({ unit, volume }) =>
      Effect.gen(function* () {
        const other = yield* TestAccess.unit(volume.projectId, "velocity");
        const expected = row.outcome === "ok" ? "ok" : "VolumeOwnershipConflict";
        const attach = VolumeMounts.attachMount({
          unitId: other,
          volumeId: volume.id,
          target: "/world",
          readOnly: false,
          user: row.user,
          shareGroupGid: null,
        });
        const attached = yield* attach.pipe(inCommit, outcomeOf);
        const settle = VolumeMounts.settleOwnership(unit, row.user, 0);
        const settled = yield* settle.pipe(inCommit, outcomeOf);
        assert.deepStrictEqual([attached, settled], [expected, expected]);
      }),
    ),
  );

  it.effect("refuses a second mount of one volume in one server as a bad mount, not a fault", () =>
    onNode(({ unit, volume }) =>
      Effect.gen(function* () {
        const attach = VolumeMounts.attachMount({
          unitId: unit,
          volumeId: volume.id,
          target: "/elsewhere",
          readOnly: false,
          user: { uid: 1000, gid: 1000 },
          shareGroupGid: null,
        });
        const again = yield* attach.pipe(inCommit, outcomeOf);
        assert.strictEqual(again, "NestedMountInvalid");
      }),
    ),
  );

  /** A fresh volume of the scene's project that nothing mounts, with one backup in `state`. */
  const backedUp = Effect.fn("VolumeRules.backedUp")(function* (
    admin: Principal,
    project: Ids.ProjectId,
    state: string,
  ) {
    const volumes = yield* Volumes.Volumes;
    const spare = yield* volumes.create(admin, project, { name: "spare", capBytes: 8 * MiB });
    const sized = state === "done" || state === "missing";
    const id = yield* Ids.make("bak");
    yield* write(
      SqlClient.SqlClient.use(
        (sql) => sql`
            INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
              format, object_key, state, size_bytes, sha256, created_at)
            VALUES (${id}, ${project}, ${spare.id}, 'spare', '{"kind":"local"}', 'manual', 'tar',
              'one.tar',
              ${state}, ${sized ? 1 : null}, ${sized ? "aa" : null}, 0)
          `,
      ),
    );
    return spare;
  });

  it.effect.each(["running", "done", "deleting", "missing", "failed"])(
    "deletes a volume with a %s backup only when told to delete its backups too",
    (state) =>
      onNode(({ admin, volume }) =>
        Effect.gen(function* () {
          const spare = yield* backedUp(admin, volume.projectId, state);
          const volumes = yield* Volumes.Volumes;
          const kept = yield* outcomeOf(volumes.delete(admin, spare.id, { deleteBackups: false }));
          assert.strictEqual(kept, state === "failed" ? "ok" : "VolumeHasBackups");
        }),
      ),
  );

  it.effect("refuses to delete a volume an operation holds", () =>
    onNode(({ admin, volume }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes.Volumes;
        const spare = yield* volumes.create(admin, volume.projectId, {
          name: "spare",
          capBytes: 8 * MiB,
        });
        yield* write(
          SqlClient.SqlClient.use((sql) =>
            Effect.andThen(
              sql`INSERT INTO operation (id, kind, actor, state, scope, created_at)
                VALUES ('op_holding', 'test', 'system', 'running', 'node', 0)`,
              sql`INSERT INTO operation_lock (resource_key, operation_id, acquired_at)
                VALUES (${`vol:${spare.id}`}, 'op_holding', 0)`,
            ),
          ),
        );
        const refused = yield* outcomeOf(volumes.delete(admin, spare.id, { deleteBackups: true }));
        assert.strictEqual(refused, "OperationBusy");
      }),
    ),
  );

  it.effect("counts a volume full to its cap as within it, one byte or inode more as over", () =>
    onNode(({ volume, directory }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes.Volumes;
        const host = yield* FakeHostControl;
        const inodes = ProjectQuota.inodeCapOf(volume.capBytes);
        const overAt = Effect.fn("VolumeRules.overAt")(function* (
          bytesUsed: number,
          inodesUsed: number,
        ) {
          yield* host.setUsage(directory, { bytesUsed, inodesUsed });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          return yield* volumes.isOverCap(volume.id);
        });
        const verdicts = [
          yield* overAt(volume.capBytes, inodes),
          yield* overAt(volume.capBytes + 1, 5),
          yield* overAt(5, inodes + 1),
        ];
        assert.deepStrictEqual(verdicts, [false, true, true]);
      }),
    ),
  );
});
