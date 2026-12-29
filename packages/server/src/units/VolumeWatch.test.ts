import { Ids } from "@alloco/contract";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestAccess from "#access/TestAccess.ts";
import { onNode, setUsage, tamper } from "#storage/TestFiles.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as VolumeWatch from "./VolumeWatch.ts";

const CAP = TestAccess.select`SELECT cap_bytes FROM volume`;

/** An operation holding the volume's lock, as a restore does while it runs. */
const lock = Effect.fn("lock")(function* (volume: Ids.VolumeId) {
  const operation = yield* Ids.make("op");
  yield* TestStore.write(
    WriteSql.use((sql) =>
      Effect.andThen(
        sql`
          INSERT INTO operation (id, kind, actor, state, scope, created_at)
          VALUES (${operation}, 'volume.restore', 'system', 'running', 'node', 0)
        `,
        sql`
          INSERT INTO operation_lock (resource_key, operation_id, acquired_at)
          VALUES (${`vol:${volume}`}, ${operation}, 0)
        `,
      ),
    ),
  );
});

const unlock = TestStore.write(
  WriteSql.use((sql) =>
    Effect.andThen(
      sql`DELETE FROM operation_lock`,
      sql`UPDATE operation SET state = 'done', finished_at = 0`,
    ),
  ),
);

layer(TestStore.platform, { buildPerTest: true })("VolumeWatch", (it) => {
  it.effect("raises once near the limit, holds while it hovers, and ends once there is room", () =>
    onNode(
      ({ volume, directory }) =>
        Effect.gen(function* () {
          const control = yield* FakeHostControl;
          const host = yield* Host;
          const [row] = yield* CAP;
          const cap = Number(row?.[0]);
          const alerts = TestAccess.select`
            SELECT subject, occurrences, resolved_at IS NULL
            FROM alert WHERE kind = 'volume_near_full' ORDER BY resolved_at IS NULL
          `;
          const at = Effect.fn("at")(function* (
            part: number,
            inodesUsed: number = 2,
            stopped: boolean = false,
          ) {
            yield* control.setUsage(directory, {
              bytesUsed: Math.floor(cap * part),
              inodesUsed,
              ...(stopped ? { unmeasured: { reason: "depth", path: "d/d/d" } } : {}),
            });
            yield* host.invalidateDiskUsageCache(directory);
            yield* VolumeWatch.pass;
            return yield* alerts;
          });
          const subject = `volume:${volume.id}`;
          const open = [[subject, 1, 1]];

          const below = yield* at(0.89);
          const cut = yield* at(0.99, 2, true);
          const near = yield* at(0.91);
          const full = yield* at(1);
          yield* lock(volume.id);
          const restoring = yield* at(0);
          yield* unlock;
          const hovering = yield* at(0.87);
          const roomy = yield* at(0.5);
          const files = yield* at(0.1, Number.MAX_SAFE_INTEGER);
          assert.deepStrictEqual(below, []);
          assert.deepStrictEqual(cut, [], "a cut walk says nothing");
          assert.deepStrictEqual(near, open);
          assert.deepStrictEqual(full, open, "filling further is not news");
          assert.deepStrictEqual(restoring, open, "a restore empties a volume before it fills it");
          assert.deepStrictEqual(hovering, open, "just under the limit does not flap");
          assert.deepStrictEqual(roomy, [[subject, 1, 0]]);
          assert.deepStrictEqual(files.at(-1), [subject, 1, 1]);
        }),
      { softQuota: true },
    ),
  );

  it.effect.each(["its cap", "an operation"] as const)(
    "says nothing of a volume that %s changed while it was measured",
    (what) =>
      onNode(
        ({ volume, directory }) =>
          Effect.gen(function* () {
            const control = yield* FakeHostControl;
            yield* setUsage(directory, { bytesUsed: volume.capBytes, inodesUsed: 2 });
            const change =
              what === "its cap"
                ? tamper((sql) => sql`UPDATE volume SET cap_bytes = cap_bytes * 2`)
                : lock(volume.id);
            const commits = yield* CommitCoordinator;
            yield* control.interceptOnce(
              "walkDiskUsage",
              directory,
              Effect.provideService(change, CommitCoordinator, commits).pipe(Effect.orDie),
            );
            yield* VolumeWatch.pass;
            const meanwhile = yield* TestAccess.select`SELECT 1 FROM alert`;
            assert.deepStrictEqual(meanwhile, []);
            yield* what === "its cap"
              ? tamper((sql) => sql`UPDATE volume SET cap_bytes = ${volume.capBytes}`)
              : unlock;
            yield* VolumeWatch.pass;
            const after = yield* TestAccess.select`SELECT 1 FROM alert`;
            assert.lengthOf(after, 1);
          }),
        { softQuota: true },
      ),
  );
});
