/**
 * A direct edit that fails. One that must pin an image or prepare volumes saves nothing until it
 * has, so failing there leaves the saved configuration exactly as it was, with nothing to put
 * back. One that the engine then refuses new live limits for is already saved: it stays saved, and the
 * server says a restart is needed. An edit under way never jams its server: another request on
 * the same server is refused busy or saved on its own, and survives the edit failing.
 *
 * The other direct changes: a create whose process cannot be recorded is removed whole, and one
 * that fails later keeps its server, shown as a failed setup (`DirectGaps`); a delete is certain
 * from the commit that retires the server; a recipe run saves nothing.
 */
import { Catalog, type Ids, Runtime } from "@alloco/contract";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as VolumeRows from "@alloco/server/storage/VolumeRows.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { EngineWatcher } from "@alloco/server/units/EngineWatcher.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Option from "effect/Option";

import {
  booted,
  created,
  decodeAccepted,
  directoryOf,
  expectFile,
  IMAGE,
  madeOf,
  NAMED,
  type Node,
  powered,
  setUp,
  status,
  unitOf,
  volumeIn,
} from "#TestNode.ts";

const MiB = 1024 * 1024;

const KEPT = `
slug: kept
name: Kept
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: ["serve"]
  workingDir: /data
volumes:
  - name: world
    target: /data
variables:
  MODE: { default: survival }
managedFiles:
  - target: /data/eula.txt
    content: "eula=true"
keyPatches:
  - target: /data/server.properties
    format: properties
    entries: [{ key: server-port, value: 25565 }]
install:
  - name: Download
    shell: { script: "echo installing" }
`;
/**
 * Manages another file, makes the patched file a managed one, sets another default, and runs
 * another command.
 */
const MOVED = KEPT.replace(
  'managedFiles:\n  - target: /data/eula.txt\n    content: "eula=true"\n',
  'managedFiles:\n  - target: /data/new.conf\n    content: "from the new revision"\n' +
    '  - target: /data/server.properties\n    content: "server-port=1"\n',
)
  .replace(/keyPatches:\n(?: {2}.*\n| {4}.*\n)+/u, "")
  .replace("MODE: { default: survival }", "DIFFICULTY: { default: hard }")
  .replace('cmd: ["serve"]', 'cmd: ["serve", "--new"]');

const post = (node: Node, path: string, json: unknown) =>
  node.send(path, { method: "POST", cookie: node.cookie, json });
const patch = (node: Node, unit: Ids.UnitId, json: unknown) =>
  node.send(`/v1/units/${unit}`, { method: "PATCH", cookie: node.cookie, json });

const recipeIn = (node: Node, yaml: string) =>
  post(node, "/v1/recipes", { slug: "kept", name: "Kept", yaml }).pipe(
    Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)),
  );
/** Appends `yaml` to `recipe` as its next revision, as last read. */
const revised = Effect.fn("revised")(function* (node: Node, recipe: Ids.RecipeId, yaml: string) {
  const url = `/v1/recipes/${recipe}`;
  const read = yield* node.send(url, { cookie: node.cookie });
  const current = yield* as(Catalog.RecipeSnapshot)(read.json);
  const sent = yield* node.send(url, {
    method: "PATCH",
    cookie: node.cookie,
    json: { yaml, revision: current.recipe.revision },
  });
  yield* status(sent, 200);
  return yield* as(Catalog.Recipe)(sent.json);
});

/** A volume no server mounted yet, nor prepared: the server that mounts it first owns it. */
const unownedIn = Effect.fn("unownedIn")(function* (node: Node, name: string) {
  const sent = yield* post(node, `/v1/projects/${node.project.id}/volumes`, {
    name,
    capBytes: 64 * MiB,
  });
  yield* status(sent, 201);
  return yield* as(Runtime.Volume)(sent.json);
});

/**
 * Everything saved about `unit`, as rows: its record, start order, mounts, files, key patches and
 * variables, who owns the volumes it mounts, and what is left to unlink.
 */
const savedOf = Effect.fn("savedOf")(function* (unit: Ids.UnitId) {
  const rows = {
    record:
      yield* TestAccess.select`SELECT name, limits_json, desired_spec_id FROM unit WHERE id = ${unit}`,
    order:
      yield* TestAccess.select`SELECT starts_after_unit_id FROM unit_dependency WHERE unit_id = ${unit}`,
    mounts:
      yield* TestAccess.select`SELECT volume_id, target, read_only FROM mount WHERE unit_id = ${unit} ORDER BY 1`,
    files:
      yield* TestAccess.select`SELECT target, content, revision FROM managed_file WHERE unit_id = ${unit} ORDER BY 1`,
    patches:
      yield* TestAccess.select`SELECT target, entries_json FROM key_patch WHERE unit_id = ${unit} ORDER BY 1`,
    variables:
      yield* TestAccess.select`SELECT key, kind, value FROM variable WHERE unit_id = ${unit} ORDER BY 1`,
    // A volume the edit only claimed stays its user's: preparing it is not saving the edit.
    owners: yield* TestAccess.select`
      SELECT id, owner_uid FROM volume
      WHERE id IN (SELECT volume_id FROM mount WHERE unit_id = ${unit}) ORDER BY 1`,
    removals:
      yield* TestAccess.select`SELECT rel_path FROM file_redaction WHERE unit_id = ${unit} ORDER BY 1`,
  };
  return canonicalJson(rows);
});

/** A game on the node's volume at `KEPT`, started; its recipe's next revision is `MOVED`. */
const aGame = Effect.fn("aGame")(function* (node: Node) {
  const recipe = yield* recipeIn(node, KEPT);
  const unit = yield* created(node, {
    name: "game",
    kind: "game",
    recipeRevisionId: recipe.latestRevision.id,
    mounts: [{ volumeId: node.volume.id, target: "/data" }],
    start: true,
  });
  yield* TestLifecycle.started(unit.id);
  const world = yield* directoryOf(node.volume.id);
  return {
    recipe,
    unit,
    file: { path: `${world}/eula.txt`, content: "eula=true" },
    // What only the revision it fails to move to would write.
    absent: `${world}/new.conf`,
  };
});

/** An app with a file in its volume, started. */
const anApp = Effect.fn("anApp")(function* (node: Node) {
  const data = yield* volumeIn(node, node.project.id, "data");
  const unit = yield* created(node, {
    name: "web",
    kind: "app",
    limits: { cpuMillis: 1000, memoryMiB: 128, pidsLimit: 256 },
    process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
    mounts: [{ volumeId: data.id, target: "/data" }],
  });
  const added = yield* post(node, `/v1/units/${unit.id}/managed-files`, {
    target: "/data/app.conf",
    content: "a=1",
  });
  yield* status(added, 201);
  yield* powered(node, unit.id, "start");
  const directory = yield* directoryOf(data.id);
  return {
    recipe: null,
    volume: data.id,
    unit,
    file: { path: `${directory}/app.conf`, content: "a=1" },
    absent: `${directory}/x.conf`,
  };
});

/** Limits no server here runs: the game's recipe and the app both ask for others. */
const limits = (cpuMillis: number) => ({ cpuMillis, memoryMiB: 96, pidsLimit: 256 });
const process = (image: string, cmd: ReadonlyArray<string>) => ({
  image,
  user: { uid: 1000, gid: 1000 },
  cmd,
});

/** The container the engine was asked for, but the CPU quota the next change sets. */
const sameContainer = (made: string) => made.replace(/"cpuQuotaMicros":\d+/u, "");

/** Asserts `unit`'s recorded container is made as `made` was, its CPU quota aside. */
const expectMade = Effect.fn("expectMade")(function* (unit: Ids.UnitId, made: string) {
  const now = yield* madeOf(unit);
  assert.strictEqual(sameContainer(now), sameContainer(made));
});

/** Edits `unit` with `body` once `refuse` is armed, and waits for its operation to end. */
const failedEdit = Effect.fn("failedEdit")(function* (
  node: Node,
  unit: Ids.UnitId,
  refuse: "update container" | "create volume",
  body: Readonly<Record<string, unknown>>,
  revision: number,
) {
  const control = yield* FakeEngine.FakeEngineControl;
  yield* control.failNext(refuse);
  const sent = yield* patch(node, unit, { revision, ...body });
  yield* status(sent, 200);
  const change = yield* as(Catalog.UnitChange)(sent.json);
  const operationId = yield* Effect.fromNullishOr(change.operationId);
  const ended = yield* (yield* OperationRunner).awaitOperation(operationId);
  assert.strictEqual(ended.state, "failed", ended.error ?? "");
  // A failure that refused an engine call reads as a lost engine: it answers again.
  yield* TestLifecycle.engineUp;
  const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
  assert.deepStrictEqual(locks, [], "nothing is left locked");
  return ended;
});

/** A held helper's gate: once `armed`, `reached` when the helper runs, which waits for `release`. */
interface Gate {
  armed: boolean;
  readonly reached: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

const gate = Effect.map(
  Effect.all(
    { reached: Deferred.make<void>(), release: Deferred.make<void>() },
    { concurrency: 1 },
  ),
  (deferreds): Gate => ({ armed: false, ...deferreds }),
);

/** Holds the first helper running `command` once `held` is armed, then lets it run as usual. */
const holding = (held: Gate, command: string) => (resolved: Resolved) =>
  held.armed && resolved.process.cmd?.[0] === command
    ? Deferred.succeed(held.reached, undefined).pipe(
        Effect.andThen(Deferred.await(held.release)),
        Effect.as(Option.none()),
      )
    : Effect.succeedNone;

/** Images whose `USER appuser` is uid 1001 in their own user database. */
const PASSWD = "root:x:0:0:root:/root:/bin/sh\nappuser:x:1001:1001::/app:/sbin/nologin\n";
const GROUP = "root:x:0:\nappgroup:x:1001:\n";

const withNamedImage = Effect.fn("withNamedImage")(function* (ref: string) {
  const control = yield* FakeEngine.FakeEngineControl;
  yield* control.addImage(ref, { user: "appuser" });
  yield* control.setImageFile(ref, "/etc/passwd", PASSWD);
  yield* control.setImageFile(ref, "/etc/group", GROUP);
});

/** A rename of `unit` at the revision it holds now: the answer's status and body. */
const renameNow = Effect.fn("renameNow")(function* (node: Node, unit: Ids.UnitId, name: string) {
  const current = yield* unitOf(node, unit);
  return yield* patch(node, unit, { revision: current.revision, name });
});

layer(TestStore.platform, { buildPerTest: true })("a direct change that fails", (it) => {
  it.effect(
    "a rename and a mount whose new volume cannot be prepared leaves the saved configuration as it was",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const server = yield* anApp(node);
          const unit = server.unit.id;
          const fresh = yield* unownedIn(node, "fresh");
          const body = { name: "renamed", mounts: [{ volumeId: fresh.id, target: "/srv" }] };
          const before = yield* savedOf(unit);
          const made = yield* madeOf(unit);
          const read = yield* unitOf(node, unit);
          yield* failedEdit(node, unit, "create volume", body, read.revision);

          // Nothing was written: no row, no revision, no removal, no restart needed.
          const saved = yield* savedOf(unit);
          assert.strictEqual(saved, before);
          const after = yield* unitOf(node, unit);
          assert.strictEqual(after.revision, read.revision);
          assert.isFalse(after.config?.pendingRestart, "restart needed");
          yield* expectFile(server.file.path, server.file.content);

          // The server is free: the next change is saved, and a restart makes what ran before.
          yield* (yield* EngineWatcher).reconcile;
          const next = yield* patch(node, unit, {
            revision: after.revision,
            limits: { ...after.limits, cpuMillis: after.limits.cpuMillis + 250 },
          });
          yield* status(next, 200);
          const nextChange = yield* as(Catalog.UnitChange)(next.json);
          if (nextChange.operationId !== null) {
            const settled = yield* (yield* OperationRunner).awaitOperation(nextChange.operationId);
            assert.strictEqual(settled.state, "done", settled.error ?? "");
          }
          yield* expectFile(server.file.path, server.file.content);
          yield* powered(node, unit, "restart");
          yield* expectMade(unit, made);
          yield* expectFile(server.file.path, server.file.content);
          yield* expectFile(server.absent, null);
        }),
      ),
  );

  it.effect(
    "a recipe move, then limits the engine refuses keeps the edit saved and says a restart is needed",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const server = yield* aGame(node);
          const unit = server.unit.id;
          const next = yield* revised(node, server.recipe.id, MOVED);
          const body = { recipeRevisionId: next.latestRevision.id, limits: limits(500) };
          const before = yield* savedOf(unit);
          const read = yield* unitOf(node, unit);
          const ended = yield* failedEdit(node, unit, "update container", body, read.revision);
          assert.include(ended.error ?? "", "update container");

          // Saved once, as asked; the container still runs the old limits until it restarts.
          const saved = yield* savedOf(unit);
          assert.notStrictEqual(saved, before);
          const after = yield* unitOf(node, unit);
          assert.strictEqual(after.revision, read.revision + 1);
          assert.deepStrictEqual(after.limits, limits(500));
          assert.isTrue(after.config?.pendingRestart, "the container runs the old limits");
          // What the edit stopped managing left with the save: nothing is pending.
          const removals = yield* TestAccess.select`SELECT rel_path FROM file_redaction`;
          assert.deepStrictEqual(removals, []);

          yield* powered(node, unit, "restart");
          const restarted = yield* unitOf(node, unit);
          assert.isFalse(restarted.config?.pendingRestart, "once restarted");
        }),
      ),
  );

  it.effect(
    "saves a managed-file change made while an edit runs, and the edit's failure keeps it",
    () =>
      Effect.gen(function* () {
        const held = yield* gate;
        yield* booted(
          Effect.gen(function* () {
            const node = yield* setUp();
            const control = yield* FakeEngine.FakeEngineControl;
            yield* control.addImage(NAMED, { user: "appuser" });
            const files = yield* volumeIn(node, node.project.id, "files");
            const directory = yield* directoryOf(files.id);
            const unit = yield* created(node, {
              name: "writer",
              kind: "app",
              process: process(IMAGE, ["serve"]),
              mounts: [{ volumeId: files.id, target: "/data" }],
              variables: [{ key: "DB_PASS", kind: "secret", value: "top-secret" }],
            });
            const added = [];
            for (const [name, content] of [
              ["app.conf", "a={{DB_PASS}}"],
              ["other.conf", "b={{DB_PASS}}"],
            ] as const) {
              const sent = yield* post(node, `/v1/units/${unit.id}/managed-files`, {
                target: `/data/${name}`,
                content,
              });
              yield* status(sent, 201);
              const file = yield* as(Runtime.ManagedFile)(sent.json);
              added.push(file);
            }
            yield* powered(node, unit.id, "start");
            const current = yield* unitOf(node, unit.id);
            // One edit: a process whose user must be resolved (held, then failing), the mount dropped.
            const sent = yield* patch(node, unit.id, {
              revision: current.revision,
              process: { image: NAMED, user: null },
              mounts: [],
            });
            yield* status(sent, 200);
            const change = yield* as(Catalog.UnitChange)(sent.json);
            yield* Deferred.await(held.reached);
            // Nothing of the edit is saved while it runs: no removal is recorded yet.
            const pending = yield* TestAccess.select`SELECT rel_path FROM file_redaction`;
            assert.deepStrictEqual(pending, []);
            // A rename is refused busy, and a managed-file delete is saved on its own.
            const renamed = yield* renameNow(node, unit.id, "renamed");
            assert.strictEqual(renamed.status, 409, Formatter.format(renamed.json));
            const [first] = added;
            const dropped = yield* node.send(
              `/v1/units/${unit.id}/managed-files/${first?.id}?revision=${first?.revision}`,
              { method: "DELETE", cookie: node.cookie },
            );
            yield* status(dropped, 204);
            yield* Deferred.succeed(held.release, undefined);
            const operationId = yield* Effect.fromNullishOr(change.operationId);
            const operation = yield* (yield* OperationRunner).awaitOperation(operationId);
            assert.strictEqual(operation.state, "failed", operation.error ?? "");

            // The delete made meanwhile stands; the edit saved nothing and left nothing locked.
            const kept = yield* TestAccess.select`
            SELECT target FROM managed_file WHERE unit_id = ${unit.id} ORDER BY 1`;
            assert.deepStrictEqual(kept, [["/data/other.conf"]]);
            const after = yield* unitOf(node, unit.id);
            assert.deepStrictEqual(
              Arr.map(after.config?.mounts ?? [], (mount) => mount.volumeId),
              [files.id],
            );
            assert.strictEqual(after.revision, current.revision);
            const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
            assert.deepStrictEqual(locks, []);
            // The deleted file is redacted on the watcher's pass; the kept one stays.
            yield* (yield* EngineWatcher).reconcile;
            yield* expectFile(`${directory}/app.conf`, "a=<REDACTED_BY_ALLOCO>");
            yield* expectFile(`${directory}/other.conf`, "b=top-secret");
            // And the server is free for the next request.
            const next = yield* renameNow(node, unit.id, "renamed");
            yield* status(next, 200);
          }),
          {
            onHelper: (resolved) =>
              resolved.process.cmd?.[0] === "resolve-user"
                ? Deferred.succeed(held.reached, undefined).pipe(
                    Effect.andThen(Deferred.await(held.release)),
                    Effect.as(Option.some({ exitCode: 1, logs: "it broke" })),
                  )
                : Effect.succeedNone,
          },
        );
      }),
  );

  it.effect("refuses a recipe move whose new file a person took meanwhile, jamming nothing", () =>
    Effect.gen(function* () {
      const held = yield* gate;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const server = yield* aGame(node);
          const unit = server.unit.id;
          // The move takes a new world, so its edit prepares it (held at its hand-over) first.
          const next = yield* revised(node, server.recipe.id, MOVED);
          const fresh = yield* unownedIn(node, "fresh");
          const before = yield* savedOf(unit);
          const read = yield* unitOf(node, unit);
          held.armed = true;
          const sent = yield* patch(node, unit, {
            revision: read.revision,
            recipeRevisionId: next.latestRevision.id,
            mounts: [{ volumeId: fresh.id, target: "/data" }],
          });
          yield* status(sent, 200);
          const change = yield* as(Catalog.UnitChange)(sent.json);
          yield* Deferred.await(held.reached);
          // A person patches keys at the place the new revision manages as a file, meanwhile.
          const claimed = yield* node.send(`/v1/units/${unit}/key-patches`, {
            method: "PUT",
            cookie: node.cookie,
            json: {
              target: "/data/new.conf",
              format: "properties",
              entries: [{ key: "mine", value: "yes" }],
              revision: null,
            },
          });
          yield* status(claimed, 200);
          const mine = yield* savedOf(unit);
          yield* Deferred.succeed(held.release, undefined);
          const operationId = yield* Effect.fromNullishOr(change.operationId);
          const operation = yield* (yield* OperationRunner).awaitOperation(operationId);
          assert.strictEqual(operation.state, "failed", operation.error ?? "");
          assert.include(operation.error ?? "", "new.conf");

          // Refused whole: the server keeps the person's file and its old revision.
          const after = yield* savedOf(unit);
          assert.notStrictEqual(after, before);
          assert.strictEqual(after, mine);
          const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
          assert.deepStrictEqual(locks, []);
          const renamed = yield* renameNow(node, unit, "renamed");
          yield* status(renamed, 200);
        }),
        { onHelper: holding(held, "chown") },
      );
    }),
  );

  it.effect(
    "refuses a staged rename onto a name another server took meanwhile, jamming nothing",
    () =>
      Effect.gen(function* () {
        const held = yield* gate;
        yield* booted(
          Effect.gen(function* () {
            const node = yield* setUp();
            const server = yield* anApp(node);
            const unit = server.unit.id;
            // The rename takes a new volume, so its edit prepares it (held at its hand-over) first.
            const fresh = yield* unownedIn(node, "fresh");
            const before = yield* savedOf(unit);
            const read = yield* unitOf(node, unit);
            held.armed = true;
            const sent = yield* patch(node, unit, {
              revision: read.revision,
              name: "renamed",
              mounts: [{ volumeId: fresh.id, target: "/srv" }],
            });
            yield* status(sent, 200);
            const change = yield* as(Catalog.UnitChange)(sent.json);
            yield* Deferred.await(held.reached);
            // Another person creates a server under the name the edit renames to, meanwhile.
            const other = yield* post(node, `/v1/projects/${node.project.id}/units`, {
              name: "renamed",
              kind: "app",
              limits: { cpuMillis: 100, memoryMiB: 64, pidsLimit: 64 },
              process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
            });
            yield* Deferred.succeed(held.release, undefined);
            const operationId = yield* Effect.fromNullishOr(change.operationId);
            const operation = yield* (yield* OperationRunner).awaitOperation(operationId);
            assert.strictEqual(other.status, 201, Formatter.format(other.json));
            assert.strictEqual(operation.state, "failed", operation.error ?? "");
            assert.include(operation.error ?? "", "A server named renamed already exists");
            const after = yield* savedOf(unit);
            assert.strictEqual(after, before);
            const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
            assert.deepStrictEqual(locks, []);
            const renamed = yield* renameNow(node, unit, "elsewhere");
            yield* status(renamed, 200);
          }),
          { onHelper: holding(held, "chown") },
        );
      }),
  );

  it.effect("keeps a volume an edit prepared its user's own, though the edit then fails", () =>
    Effect.gen(function* () {
      const held = yield* gate;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          yield* withNamedImage(NAMED);
          const server = yield* anApp(node);
          const unit = server.unit.id;
          const other = yield* created(node, {
            name: "other",
            kind: "app",
            process: process(IMAGE, ["serve"]),
          });
          const fresh = yield* unownedIn(node, "fresh");
          const read = yield* unitOf(node, unit);
          // A new image's user, a new volume prepared for it, and a start order on `other`.
          held.armed = true;
          const sent = yield* patch(node, unit, {
            revision: read.revision,
            process: { image: NAMED, user: null },
            mounts: [{ volumeId: fresh.id, target: "/srv" }],
            startsAfter: [other.id],
          });
          yield* status(sent, 200);
          const change = yield* as(Catalog.UnitChange)(sent.json);
          yield* Deferred.await(held.reached);
          // `other` goes while the edit runs: the edit's commit then finds its start order broken.
          const deleted = yield* node.send(`/v1/units/${other.id}`, {
            method: "DELETE",
            cookie: node.cookie,
          });
          yield* status(deleted, 202);
          const deleting = yield* decodeAccepted(deleted.json);
          const gone = yield* (yield* OperationRunner).awaitOperation(deleting.operationId);
          assert.strictEqual(gone.state, "done", gone.error ?? "");
          yield* Deferred.succeed(held.release, undefined);
          const operationId = yield* Effect.fromNullishOr(change.operationId);
          const operation = yield* (yield* OperationRunner).awaitOperation(operationId);
          assert.strictEqual(operation.state, "failed", operation.error ?? "");

          // The volume was handed over to the image's user before the commit refused the edit:
          // the catalog records that owner, never none.
          const record = yield* (yield* ReadDb).read(VolumeRows.fetchVolume(fresh.id));
          assert.strictEqual(record.allocation?.preparation.handOver, true, operation.error ?? "");
          assert.deepStrictEqual(record.owner, { uid: 1001, gid: 1001 });
          const after = yield* unitOf(node, unit);
          assert.strictEqual(after.revision, read.revision);
          assert.deepStrictEqual(
            Arr.map(after.config?.mounts ?? [], (mount) => mount.volumeId),
            [server.volume],
          );
        }),
        { onHelper: holding(held, "resolve-user") },
      );
    }),
  );
});
