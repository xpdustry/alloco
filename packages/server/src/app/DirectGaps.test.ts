import { Catalog, FileMode, History, type Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Option from "effect/Option";

import * as TestAccess from "#access/TestAccess.ts";
import { as, type Sent } from "#api/TestHttp.ts";
import { Builds } from "#builds/Builds.ts";
import { Engine } from "#engine/Engine.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import type { CreateBody } from "#engine/Hardening.ts";
import { Label } from "#engine/Labels.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import * as TestStore from "#store/TestStore.ts";

import { booted, decodeAccepted, IMAGE, type Node, setUp } from "./TestNode.ts";

/** An image like a real non-root one: `USER appuser`, its account in its own user database. */
const NAMED = "ghcr.io/acme/named:1";
const MiB = 1024 * 1024;

const withNamedImage = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  yield* control.addImage(NAMED, { user: "appuser" });
  yield* control.setImageFile(
    NAMED,
    "/etc/passwd",
    "root:x:0:0:root:/root:/bin/sh\nappuser:x:1001:1001::/app:/sbin/nologin\n",
  );
  yield* control.setImageFile(NAMED, "/etc/group", "root:x:0:\nappgroup:x:1001:\n");
});

const ok = (sent: Sent, status: number) =>
  Effect.sync(() => assert.strictEqual(sent.status, status, Formatter.format(sent.json)));

const create = Effect.fn("create")(function* (node: Node, json: unknown) {
  const sent = yield* node.send(`/v1/projects/${node.project.id}/units`, {
    method: "POST",
    cookie: node.cookie,
    json,
  });
  yield* ok(sent, 201);
  return yield* as(Catalog.UnitChange)(sent.json);
});

/** The operation a change started, once it ended. */
const ended = Effect.fn("ended")(function* (operationId: Ids.OperationId | null) {
  if (operationId === null) return yield* Effect.die("the change started no operation");
  return yield* (yield* OperationRunner).awaitOperation(operationId);
});

const read = (node: Node, unit: Ids.UnitId) =>
  node.send(`/v1/units/${unit}`, { cookie: node.cookie }).pipe(
    Effect.flatMap((sent) => as(Catalog.UnitSnapshot)(sent.json)),
    Effect.map((snapshot) => snapshot.unit),
  );

const operationsOn = (node: Node, scope: string) =>
  node
    .send(`/v1/operations?scope=${scope}`, { cookie: node.cookie })
    .pipe(Effect.flatMap((sent) => as(Runtime.OperationList)(sent.json)));

const historyOf = (node: Node, scope: string) =>
  node
    .send(`/v1/history?scope=${scope}`, { cookie: node.cookie })
    .pipe(Effect.flatMap((sent) => as(History.HistoryPage)(sent.json)));

/** A succeeded Git build of the node's project. */
const succeededBuild = Effect.fn("succeededBuild")(function* (node: Node) {
  const sent = yield* node.send(`/v1/projects/${node.project.id}/builds`, {
    method: "POST",
    cookie: node.cookie,
    json: { repository: "https://github.com/acme/app", ref: "main" },
  });
  const { operationId } = yield* decodeAccepted(sent.json);
  const built = yield* ended(operationId);
  assert.strictEqual(built.state, "done", built.error ?? "");
  const { value } = yield* (yield* Builds).list(node.admin, node.project.id);
  return yield* Effect.fromNullishOr(value[0]);
});

/** Everything a create could leave behind, but its operation and History. */
const footprint = Effect.gen(function* () {
  return {
    units: yield* TestAccess.select`SELECT name FROM units WHERE deleted_at IS NULL ORDER BY name`,
    volumes:
      yield* TestAccess.select`SELECT name FROM volumes WHERE deleted_at IS NULL ORDER BY name`,
    allocations:
      yield* TestAccess.select`SELECT count(*) FROM volume_allocations WHERE released_at IS NULL`,
    owners:
      yield* TestAccess.select`SELECT id, owner_uid, owner_gid FROM volumes WHERE deleted_at IS NULL ORDER BY id`,
    ports: yield* TestAccess.select`SELECT container_port, protocol FROM unit_ports ORDER BY 1`,
    mounts: yield* TestAccess.select`SELECT unit_id, volume_id FROM mounts ORDER BY 1, 2`,
    variables: yield* TestAccess.select`SELECT key FROM variables ORDER BY key`,
    budget: yield* TestOps.budgetHolds,
  };
});

/** Fails the first worker `matches`. */
const failingOnce = (matches: (body: CreateBody) => boolean) => {
  let failed = false;
  return (body: CreateBody) =>
    Effect.sync(() => {
      if (failed || !matches(body)) return Option.none();
      failed = true;
      return Option.some({ exitCode: 1, logs: "it broke" });
    });
};

/** The named image declares and holds `VOLUME /app/data`: a volume mounted there is seeded from it. */
const seedsData = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  const engine = yield* Engine;
  const image = yield* Effect.orDie(engine.inspectImage(NAMED));
  const digest = yield* Effect.fromNullishOr(image.repoDigests[0]);
  yield* control.declareVolumes(digest, ["/app/data"]);
  yield* control.setArchive(digest, "/app/data", {
    stat: {
      name: "data",
      size: 4096,
      kind: "directory",
      mode: FileMode.fromStat(0o750),
      mtime: "",
      linkTarget: "",
    },
    chunks: [new TextEncoder().encode("tar")],
  });
});

/** The server's operations list the create, and its History links it. */
const findable = Effect.fn("findable")(function* (
  node: Node,
  unit: Ids.UnitId,
  operation: Ids.OperationId,
) {
  const scope = `unit:${unit}`;
  const operations = yield* operationsOn(node, scope);
  assert.include(
    Arr.map(operations.operations, (one) => one.id),
    operation,
  );
  const history = yield* historyOf(node, scope);
  assert.isTrue(
    Arr.some(history.entries, (entry) => entry.operationId === operation),
    "its History links the create",
  );
});

layer(TestStore.platform, { buildPerTest: true })("direct requests", (it) => {
  it.effect("says which build a server runs, and that its image supplied its user", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withNamedImage;
        const build = yield* succeededBuild(node);
        const built = yield* create(node, {
          name: "built",
          kind: "app",
          process: { buildId: build.id },
        });
        yield* ended(built.operationId);
        const named = yield* create(node, {
          name: "named",
          kind: "app",
          process: { image: NAMED },
        });
        yield* ended(named.operationId);
        const fromBuild = (yield* read(node, built.unit.id)).config?.process;
        assert.strictEqual(fromBuild?.buildId, build.id);
        const fromImage = (yield* read(node, named.unit.id)).config?.process;
        assert.isNull(fromImage?.user);
        assert.deepStrictEqual(fromImage?.runsAs, { uid: 1001, gid: 1001 });
        assert.isNull(fromImage?.buildId);

        // A new command keeps the build and the image's user, and pins again.
        const edited = yield* node.send(`/v1/units/${built.unit.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: {
            revision: built.unit.revision,
            process: { ...fromBuild, cmd: ["serve", "--fast"] },
          },
        });
        yield* ok(edited, 200);
        const repinned = yield* ended((yield* as(Catalog.UnitChange)(edited.json)).operationId);
        assert.strictEqual(repinned.state, "done", repinned.error ?? "");
        const after = (yield* read(node, built.unit.id)).config?.process;
        assert.deepStrictEqual(after?.cmd, ["serve", "--fast"]);
        assert.strictEqual(after?.buildId, build.id);
      }),
    ),
  );

  it.effect("refuses a game a process other than its recipe's", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const game = yield* create(node, {
          name: "game",
          kind: "game",
          recipeRevisionId: node.revision,
          mounts: [{ volumeId: node.volume.id, target: "/data" }],
        });
        yield* ended(game.operationId);
        const unit = yield* read(node, game.unit.id);
        const process = yield* Effect.fromNullishOr(unit.config?.process);
        const sent = yield* node.send(`/v1/units/${unit.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: { revision: unit.revision, process: { ...process, cmd: ["sh"] } },
        });
        yield* ok(sent, 422);
      }),
    ),
  );

  it.effect("undoes a create whose image cannot be pinned or cannot own its volumes", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withNamedImage;
        const before = yield* footprint;
        const cases = [
          // The world volume belongs to 1000:1000; the image runs as 1001:1001.
          [
            "an image user another owns the volume of",
            { image: NAMED },
            [
              { volumeId: node.volume.id, target: "/app/world" },
              { create: { name: "fresh", capBytes: 64 * MiB }, target: "/app/fresh" },
            ],
          ],
          [
            "an image no registry has",
            { image: "ghcr.io/acme/missing:1" },
            [{ create: { name: "fresh", capBytes: 64 * MiB }, target: "/app/fresh" }],
          ],
        ] as const;
        for (const [why, process, mounts] of cases) {
          const made = yield* create(node, {
            name: why.split(" ")[1] ?? "doomed",
            kind: "app",
            process,
            mounts,
            ports: [{ containerPort: 80, protocol: "tcp" }],
            variables: [{ key: "TOKEN", kind: "secret", value: "hunter2" }],
            start: true,
          });
          const failed = yield* ended(made.operationId);
          assert.strictEqual(failed.state, "failed", why);
          const after = yield* footprint;
          assert.deepStrictEqual(after, before, `${why} left something`);
          // How it went stays readable where the server was.
          const operation = yield* node.send(`/v1/operations/${failed.id}`, {
            cookie: node.cookie,
          });
          yield* ok(operation, 200);
          const listed = yield* operationsOn(node, `project:${node.project.id}`);
          assert.isTrue(
            Arr.some(listed.operations, (one) => one.id === failed.id),
            why,
          );
        }
      }),
    ),
  );

  it.effect("shows a game's create waiting on a person from the server, until it is retried", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const made = yield* create(node, {
          name: "game",
          kind: "game",
          recipeRevisionId: node.revision,
          mounts: [{ volumeId: node.volume.id, target: "/data" }],
          start: true,
        });
        // An install step changes data: its failure waits on a person.
        const waiting = yield* ended(made.operationId);
        assert.strictEqual(waiting.state, "needs_attention");
        const unit = yield* read(node, made.unit.id);
        assert.strictEqual(unit.observedState, "stopped");
        assert.strictEqual(unit.setup?.operationId, waiting.id);
        assert.strictEqual(unit.setup?.state, "needs_attention");
        assert.isNotNull(unit.setup?.error ?? null);
        yield* findable(node, unit.id, waiting.id);

        const retried = yield* node.send(`/v1/operations/${waiting.id}/recover`, {
          method: "POST",
          cookie: node.cookie,
          json: { decision: "retry" },
        });
        yield* ok(retried, 200);
        const done = yield* ended(waiting.id);
        assert.strictEqual(done.state, "done", done.error ?? "");
        const after = yield* read(node, unit.id);
        assert.isNull(after.setup);
        assert.strictEqual(after.observedState, "running");
      }),
      { onHelper: failingOnce((body) => body.Labels[Label.kind] === "installer") },
    ),
  );

  it.effect("shows an app's failed create from the server, until it runs", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withNamedImage;
        yield* seedsData;
        const made = yield* create(node, {
          name: "web",
          kind: "app",
          process: { image: NAMED },
          mounts: [{ create: { name: "data", capBytes: 64 * MiB }, target: "/app/data" }],
          start: true,
        });
        const failed = yield* ended(made.operationId);
        assert.strictEqual(failed.state, "failed");
        const unit = yield* read(node, made.unit.id);
        assert.strictEqual(unit.observedState, "stopped");
        assert.strictEqual(unit.setup?.operationId, failed.id);
        assert.strictEqual(unit.setup?.state, "failed");
        yield* findable(node, unit.id, failed.id);

        // Saving the mounts it reads prepares what the failure left, then it starts.
        const config = yield* Effect.fromNullishOr(unit.config);
        const saved = yield* node.send(`/v1/units/${unit.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: { revision: unit.revision, mounts: config.mounts },
        });
        yield* ok(saved, 200);
        const prepared = yield* ended((yield* as(Catalog.UnitChange)(saved.json)).operationId);
        assert.strictEqual(prepared.state, "done", prepared.error ?? "");
        assert.strictEqual((yield* read(node, unit.id)).setup?.state, "failed");
        const started = yield* node.send(`/v1/units/${unit.id}/actions/start`, {
          method: "POST",
          cookie: node.cookie,
        });
        yield* ok(started, 200);
        yield* TestLifecycle.started(unit.id);
        const running = yield* read(node, unit.id);
        assert.strictEqual(running.observedState, "running");
        assert.isNull(running.setup);
      }),
      { onHelper: failingOnce((body) => body.Cmd?.[0] === "seed") },
    ),
  );

  it.effect("reads a server that never ran as stopped, not unknown", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const made = yield* create(node, { name: "idle", kind: "app", process: { image: IMAGE } });
        yield* ended(made.operationId);
        const unit = yield* read(node, made.unit.id);
        assert.strictEqual(unit.observedState, "stopped");
        assert.isNull(unit.setup);
        const bare = yield* read(
          node,
          (yield* create(node, { name: "bare", kind: "app" })).unit.id,
        );
        assert.strictEqual(bare.observedState, "stopped");
      }),
    ),
  );
});
