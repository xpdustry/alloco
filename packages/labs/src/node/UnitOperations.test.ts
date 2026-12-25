import { Backups, Catalog, type Ids } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, jsonText } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import {
  booted,
  created,
  decodeAccepted,
  done,
  edited,
  IMAGE,
  type Node,
  restoreOf,
  setUp,
  unitOf,
  volumeIn,
} from "#TestNode.ts";

/** An app on `volume`, running; or with nothing mounted when `volume` is `null`. */
const appOn = (node: Node, name: string, volume: Ids.VolumeId | null) =>
  created(node, {
    name,
    kind: "app",
    process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
    mounts: volume === null ? [] : [{ volumeId: volume, target: "/srv" }],
    start: true,
  });

/** Edits `unit` from the revision it was read at, and answers the operation it started. */
const edit = Effect.fn("edit")(function* (
  node: Node,
  unit: Catalog.Unit,
  json: Readonly<Record<string, unknown>>,
) {
  const sent = yield* node.send(`/v1/units/${unit.id}`, {
    method: "PATCH",
    cookie: node.cookie,
    json: { revision: unit.revision, ...json },
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 200, body);
  const change = yield* as(Catalog.UnitChange)(sent.json);
  return yield* Effect.fromNullishOr(change.operationId);
});

const backUp = Effect.fn("backUp")(function* (node: Node, volume: Ids.VolumeId) {
  const sent = yield* node.send(`/v1/volumes/${volume}/backups`, {
    method: "POST",
    cookie: node.cookie,
  });
  const { operationId } = yield* decodeAccepted(sent.json);
  yield* done(operationId);
  const listed = yield* node
    .send(`/v1/projects/${node.project.id}/backups`, { cookie: node.cookie })
    .pipe(Effect.flatMap((read) => as(Backups.BackupList)(read.json)));
  return yield* Arr.findFirst(
    listed.backups,
    (backup) => backup.kind === "manual" && backup.volume.id === volume,
  ).pipe(Effect.fromOption, Effect.orDie);
});

const locksHeld = TestAccess.select`SELECT resource_key FROM operation_lock`;

layer(TestStore.platform, { buildPerTest: true })("labs/node/Unit operations", (it) => {
  it.effect("fails a restart that stopped its unit and could not start it, freeing it", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const lobby = yield* appOn(node, "restart-me", null);
        assert.strictEqual(lobby.observedState, "running");
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.failNext("start container");
        const sent = yield* node.send(`/v1/units/${lobby.id}/actions/restart`, {
          method: "POST",
          cookie: node.cookie,
        });
        const body = yield* jsonText(sent.json);
        assert.strictEqual(sent.status, 503, body);
        assert.include(body, "engine-offline");
        const after = yield* unitOf(node, lobby.id);
        assert.strictEqual(after.observedState, "stopped");
        const locks = yield* locksHeld;
        assert.deepStrictEqual(locks, []);
      }),
    ),
  );

  it.effect(
    "saves a readiness check as asked, refuses one that cannot be made, and reports each run's",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const image = { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] };
          const db = yield* created(node, {
            name: "db",
            kind: "app",
            process: { ...image, readiness: { type: "tcp", port: 5432 } },
            start: true,
          });
          assert.deepStrictEqual(db.config?.process?.readiness, { type: "tcp", port: 5432 });
          // The check is asked as the start's own pass ends: the run is ready by its answer.
          yield* TestLifecycle.recorded;
          const first = yield* unitOf(node, db.id);
          assert.isTrue(first.runtime.ready);
          assert.isNotNull(first.runtime.readyAt);
          assert.deepInclude(first.runtime.readinessProbe, {
            ok: true,
            detail: "Port 5432 accepts connections.",
          });

          const http: Catalog.UnitReadiness = {
            type: "http",
            port: 8080,
            path: "/healthz?deep=1",
            expectedStatus: 204,
            intervalSeconds: 5,
            probeTimeoutSeconds: 3,
            timeoutSeconds: 600,
          };
          yield* edited(node, db.id, { process: { ...image, readiness: http } });
          const saved = yield* unitOf(node, db.id);
          assert.deepStrictEqual(saved.config?.process?.readiness, http);
          assert.isTrue(saved.config?.pendingRestart, "it applies from the next start");

          for (const readiness of [
            { type: "tcp", port: 0 },
            { type: "tcp", port: 5432, intervalSeconds: 0 },
            { type: "http", port: 80, path: "healthz" },
            { type: "http", port: 80, path: "/a b" },
            { type: "http", port: 80, path: "/", expectedStatus: 99 },
            // An interim 1xx never reaches the check: only a final status can be waited for.
            { type: "http", port: 80, path: "/", expectedStatus: 102 },
            { type: "http", port: 80, path: "/", expectedStatus: 600 },
            { type: "docker", timeoutSeconds: 4 },
            { type: "console", doneLine: "" },
            { type: "exec", command: ["true"] },
          ]) {
            const sent = yield* node.send(`/v1/units/${db.id}`, {
              method: "PATCH",
              cookie: node.cookie,
              json: { revision: saved.revision, process: { ...image, readiness } },
            });
            assert.strictEqual(sent.status, 400, `a ${readiness.type} check was saved`);
          }
          const kept = yield* unitOf(node, db.id);
          assert.deepStrictEqual(kept.config?.process?.readiness, http);

          // `null`, like leaving it out, is ready as soon as it runs.
          yield* edited(node, db.id, { process: { ...image, readiness: null } });
          const cleared = yield* unitOf(node, db.id);
          assert.deepStrictEqual(cleared.config?.process?.readiness, { type: "running" });
        }),
      ),
  );

  it.effect("holds a resize the engine failed until it answers, the record written once", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const lobby = yield* appOn(node, "lobby", node.volume.id);
        const limits = { cpuMillis: 500, memoryMiB: 384, pidsLimit: 256 };
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.disconnect;
        const operationId = yield* edit(node, lobby, { limits });
        const operationRunner = yield* OperationRunner;
        const ended = yield* operationRunner.awaitOperation(operationId);
        // Its end is decided, but with the engine away nothing can confirm its workers stopped.
        assert.strictEqual(ended.state, "needs_attention");
        assert.include(ended.error ?? "", "abandon could not stop worker");
        const written = yield* unitOf(node, lobby.id);
        assert.strictEqual(written.revision, lobby.revision + 1);
        yield* control.reconnect;
        yield* operationRunner.resumeAll;
        const finished = yield* operationRunner.awaitOperation(operationId);
        assert.strictEqual(finished.state, "failed");
        // Saved once by the request; only applying them to the container failed.
        const once = yield* unitOf(node, lobby.id);
        assert.strictEqual(once.revision, lobby.revision + 1, "the record is written once");
        assert.deepStrictEqual(once.limits, limits);
        assert.isTrue(once.config?.pendingRestart, "the container runs the old limits");
      }),
    ),
  );

  it.effect(
    "saves a process while the engine is away, and frees a unit its failed change held",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const lobby = yield* appOn(node, "lobby", node.volume.id);
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.disconnect;
          // Its image is pinned already and saving restarts nothing: no engine is needed.
          yield* Effect.flatMap(
            edit(node, lobby, {
              process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve", "--next"] },
            }),
            done,
          );
          const saved = yield* unitOf(node, lobby.id);
          assert.deepStrictEqual(saved.config?.process?.cmd, ["serve", "--next"]);
          const specs = yield* TestAccess.select`
            SELECT s.spec_json FROM unit u JOIN effective_spec s
            ON s.id = u.desired_spec_id WHERE u.id = ${lobby.id}
          `;
          const text = yield* jsonText(specs);
          assert.include(text, "--next");

          // Limits go to the running container: with the engine away, that change fails.
          const operationId = yield* edit(node, saved, {
            limits: { cpuMillis: 500, memoryMiB: 384, pidsLimit: 256 },
          });
          const operationRunner = yield* OperationRunner;
          const stuck = yield* operationRunner.awaitOperation(operationId);
          assert.strictEqual(stuck.state, "needs_attention");
          const held = yield* unitOf(node, lobby.id);
          const blocked = yield* node.send(`/v1/units/${lobby.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { name: "renamed-while-locked", revision: held.revision },
          });
          assert.strictEqual(blocked.status, 409, "an operation waiting on a person holds it");
          yield* control.reconnect;
          yield* operationRunner.resumeAll;
          const finished = yield* operationRunner.awaitOperation(operationId);
          assert.strictEqual(finished.state, "failed");
          const locks = yield* locksHeld;
          assert.deepStrictEqual(locks, [], "a failed change releases what it held");
          const free = yield* unitOf(node, lobby.id);
          const renamed = yield* node.send(`/v1/units/${lobby.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { name: "renamed-once-free", revision: free.revision },
          });
          const renamedBody = yield* jsonText(renamed.json);
          assert.strictEqual(renamed.status, 200, renamedBody);
        }),
      ),
  );

  it.effect("puts back each restore's own mounters, keeping stopped only those asked to stay", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const spare = yield* volumeIn(node, node.project.id, "spare");
        const kept = yield* appOn(node, "kept", node.volume.id);
        const back = yield* appOn(node, "back", spare.id);
        const first = yield* backUp(node, node.volume.id);
        const second = yield* backUp(node, spare.id);
        // Sent together, one per volume: each holds its own volume and mounters.
        const restores = yield* Effect.all(
          [restoreOf(node, first.id, true), restoreOf(node, second.id, false)],
          { concurrency: "unbounded" },
        );
        yield* Effect.forEach(restores, done, { concurrency: 1, discard: true });
        const states = yield* Effect.forEach(
          [kept, back],
          (unit) => Effect.map(unitOf(node, unit.id), (read) => read.observedState),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(states, ["stopped", "running"]);
      }),
    ),
  );
});
