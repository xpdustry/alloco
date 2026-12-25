/**
 * What `pendingRestart` claims: a live resize needs no restart (only an advisory), and a refused
 * one says so.
 */
import { Catalog, type Ids } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import {
  booted,
  created,
  done,
  edited,
  IMAGE,
  type Node,
  powered,
  setUp,
  unitOf,
} from "#TestNode.ts";

const MiB = 1024 * 1024;

/** Another digest of the image, one its registry holds. */
const NEXT = "registry.example/paper@sha256:def";

const published = (image: string) =>
  Effect.flatMap(FakeEngine.FakeEngineControl, (control) => control.addImage(image));

const limits = (memoryMiB: number) => ({ cpuMillis: 500, memoryMiB, pidsLimit: 256 });

const running = (node: Node, extra: Readonly<Record<string, unknown>> = {}) =>
  created(node, {
    name: "web",
    kind: "app",
    limits: limits(1024),
    process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
    start: true,
    ...extra,
  });

const claims = (unit: Catalog.Unit) => ({
  pendingRestart: unit.config?.pendingRestart,
  reasons: unit.config?.pendingRestartReasons,
  notes: unit.config?.restartNotes,
});

const IN_SYNC: ReturnType<typeof claims> = { pendingRestart: false, reasons: [], notes: [] };

const pending = (...reasons: ReadonlyArray<Catalog.PendingRestartReason>) => ({
  pendingRestart: true,
  reasons,
  notes: [],
});

const stale = (
  sizeMiB: number,
  nextSizeMiB: number,
  paths = ["/tmp", "/var/tmp", "/dev/shm"],
): ReturnType<typeof claims> => ({
  ...IN_SYNC,
  notes: [{ code: "tmp_size_stale", paths, sizeMiB, nextSizeMiB }],
});

const claimsOf = (node: Node, unit: Ids.UnitId) => Effect.map(unitOf(node, unit), claims);

/** `/tmp`'s and `/dev/shm`'s sizes, as the last server was made to run with. */
const madeSizes = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  const made = yield* control.created;
  const servers = Arr.filter(made, (each) => each.resolved.labels["alloco.kind"] === "server");
  const { resolved } = yield* Effect.fromOption(Arr.last(servers));
  return {
    tmp: resolved.tmpfs.find((entry) => entry.path === "/tmp")?.bytes,
    shm: resolved.shmBytes,
  };
});

layer(TestStore.platform, { buildPerTest: true })("labs/node/Restart reasons", (it) => {
  it.effect("takes a memory resize live, noting only the sizes a restart will change", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* running(node);
        const first = yield* madeSizes;
        assert.strictEqual(first.shm, 256 * MiB);
        assert.strictEqual(first.tmp, 256 * MiB);

        // The request's own answer, which may come before the operation applied anything.
        const sent = yield* node.send(`/v1/units/${unit.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: { revision: unit.revision, limits: limits(2048) },
        });
        const answered = yield* as(Catalog.UnitChange)(sent.json);
        assert.deepStrictEqual(answered.unit.config?.pendingRestartReasons, []);
        const applying = yield* Effect.fromNullishOr(answered.operationId);
        yield* done(applying);
        const raised = yield* claimsOf(node, unit.id);
        assert.deepStrictEqual(raised, stale(256, 512));

        const restarted = yield* powered(node, unit.id, "restart");
        assert.deepStrictEqual(claims(restarted), IN_SYNC);
        const second = yield* madeSizes;
        assert.strictEqual(second.shm, 512 * MiB);
        assert.strictEqual(second.tmp, 512 * MiB);
      }),
    ),
  );

  it.effect("keeps sizes the process sets itself out of the note, and in the restart check", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const process = {
          image: IMAGE,
          user: { uid: 1000, gid: 1000 },
          cmd: ["serve"],
          tmpfs: [{ path: "/tmp", sizeMiB: 32 }],
          shmSizeBytes: 16 * MiB,
        };
        const unit = yield* running(node, { process });
        const raised = yield* edited(node, unit.id, { limits: limits(2048) });
        assert.deepStrictEqual(claims(raised), stale(256, 512, ["/var/tmp"]));

        const resized = yield* edited(node, unit.id, {
          process: { ...process, shmSizeBytes: 32 * MiB },
        });
        assert.deepStrictEqual(resized.config?.pendingRestartReasons, ["process"]);
      }),
    ),
  );

  it.effect("says a refused resize waits for a restart", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* running(node);
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.failNext("update container", 1, "server");
        const sent = yield* node.send(`/v1/units/${unit.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: { revision: unit.revision, limits: limits(512) },
        });
        const change = yield* as(Catalog.UnitChange)(sent.json);
        const operationId = yield* Effect.fromNullishOr(change.operationId);
        yield* (yield* OperationRunner).awaitOperation(operationId);
        const after = yield* claimsOf(node, unit.id);
        assert.deepStrictEqual(after, pending("limits_live_failed"));

        // The same rows while the step still waits: nothing has failed yet.
        yield* TestStore.write(
          WriteSql.use((sql) =>
            Effect.andThen(
              sql`
                UPDATE operation SET state = 'running', finished_at = NULL
                WHERE id = ${operationId}
              `,
              sql`
                UPDATE operation_step SET state = 'waiting' WHERE operation_id = ${operationId}
              `,
            ),
          ),
        );
        const applying = yield* claimsOf(node, unit.id);
        assert.deepStrictEqual(applying, IN_SYNC);
      }),
    ),
  );

  it.effect("asks a restart for the image alone when an edit names only the image", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* published(NEXT);
        // Console and the tmpfs mode are left to their defaults: the merged edit must not spell them.
        const unit = yield* running(node, {
          process: {
            image: IMAGE,
            user: { uid: 1000, gid: 1000 },
            cmd: ["serve"],
            tmpfs: [{ path: "/cache", sizeMiB: 64 }],
          },
        });
        const moved = yield* edited(node, unit.id, {
          process: { image: NEXT },
        });
        assert.deepStrictEqual(claims(moved), pending("image"));
        assert.deepStrictEqual(moved.config?.process?.cmd, ["serve"]);
      }),
    ),
  );
});
