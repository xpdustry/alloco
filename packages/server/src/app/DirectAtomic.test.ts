/**
 * A direct change on one server: it destroys nothing until it can no longer fail, and then only
 * what it read; what is saved, what runs and "restart needed" agree; an answered request did
 * what it asked.
 */
import { Catalog, FileMode, type Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Option from "effect/Option";

import { Organisations } from "#access/Organisations.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { as, revisionAt, type Sent } from "#api/TestHttp.ts";
import { Builds } from "#builds/Builds.ts";
import { canonicalJson } from "#engine/CanonicalJson.ts";
import { Engine } from "#engine/Engine.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { hostGid, hostUid } from "#host/Ownership.ts";
import { EngineWatcher } from "#lifecycle/EngineWatcher.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { managedPathsIn, managedPlacesIn } from "#storage/ManagedFiles.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  booted,
  created,
  decodeAccepted,
  edited,
  IMAGE,
  type Node,
  powered,
  setUp,
  unitOf,
  volumeIn,
} from "./TestNode.ts";

const MiB = 1024 * 1024;
const MISSING = "ghcr.io/acme/missing:1";
/** An image whose `USER` names an account: pinning it reads its user database first. */
const NAMED = "ghcr.io/acme/named:1";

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
  EULA: { secret: true, required: true }
managedFiles:
  - target: /data/eula.txt
    content: "eula={{EULA}}"
    templated: true
install:
  - name: Download
    shell: { script: "echo installing" }
`;
/** The game's file holds its `EULA` secret: once dropped, only its redaction stays. */
const EULA = [{ key: "EULA", kind: "secret", value: "true" }];
const REDACTED_EULA = "eula=<REDACTED_BY_ALLOCO>";
/** The next revision stops managing the file. */
const DROPPED = KEPT.replace(
  'managedFiles:\n  - target: /data/eula.txt\n    content: "eula={{EULA}}"\n    templated: true\n',
  "",
);
/** The next revision still manages it, and installs something else. */
const STILL = KEPT.replace("echo installing", "echo installing more");

const encode = (value: string) => new TextEncoder().encode(value);

const status = (sent: Sent, expected: number) =>
  Effect.sync(() => assert.strictEqual(sent.status, expected, Formatter.format(sent.json)));

const patch = (node: Node, unit: Ids.UnitId, json: unknown) =>
  node.send(`/v1/units/${unit}`, { method: "PATCH", cookie: node.cookie, json });
const post = (node: Node, path: string, json?: unknown) =>
  node.send(path, { method: "POST", cookie: node.cookie, ...(json === undefined ? {} : { json }) });
const remove = (node: Node, unit: Ids.UnitId) =>
  node.send(`/v1/units/${unit}`, { method: "DELETE", cookie: node.cookie });
const changeOf = (sent: Sent) => as(Catalog.UnitChange)(sent.json);

/** The operation a change started, once it ended. */
const ended = Effect.fn("ended")(function* (operationId: Ids.OperationId | null) {
  if (operationId === null) return yield* Effect.die("the change started no operation");
  return yield* (yield* OperationRunner).awaitOperation(operationId);
});

/** The answer was 200 and named no operation: the request saved the edit itself. */
const savedDirectly = Effect.fn("savedDirectly")(function* (sent: Sent) {
  yield* status(sent, 200);
  const change = yield* changeOf(sent);
  assert.isNull(change.operationId, "an edit with nothing to pin or prepare runs no operation");
});

/** The answer was `code`, and the operation it names has ended. */
const settled = Effect.fn("settled")(function* (sent: Sent, code: 200 | 201) {
  yield* status(sent, code);
  const change = yield* changeOf(sent);
  return yield* ended(change.operationId);
});

/** The delete was accepted, and its operation ended done. */
const deletedWhole = Effect.fn("deletedWhole")(function* (sent: Sent) {
  yield* status(sent, 202);
  const { operationId } = yield* decodeAccepted(sent.json);
  const operation = yield* ended(operationId);
  assert.strictEqual(operation.state, "done", operation.error ?? "");
});

/** What `path` holds on the host: its text, `null` when there is no file. */
const fileAt = Effect.fn("fileAt")(function* (path: string) {
  const entry = yield* (yield* FakeHostControl).entry(path);
  return entry?.type === "file" ? new TextDecoder().decode(entry.content) : null;
});

const expectFile = Effect.fn("expectFile")(function* (path: string, expected: string | null) {
  const found = yield* fileAt(path);
  assert.strictEqual(found, expected, path);
});

const expectRemovals = Effect.fn("expectRemovals")(function* (
  expected: ReadonlyArray<ReadonlyArray<string>>,
) {
  const pending = yield* TestAccess.select`SELECT rel_path FROM file_redaction ORDER BY 1`;
  assert.deepStrictEqual(pending, expected);
});

/** Sets `unit`'s `DB_PASS` secret, then manages `target` from a template that fills it in. */
const secretFile = Effect.fn("secretFile")(function* (
  node: Node,
  unit: Ids.UnitId,
  target: string,
  line: string,
) {
  const listed = yield* node.send(`/v1/units/${unit}/variables`, { cookie: node.cookie });
  const current = yield* as(Catalog.VariableList)(listed.json);
  if (!current.variables.some((one) => one.key === "DB_PASS")) {
    const secret = yield* post(node, `/v1/units/${unit}/variables`, {
      edits: [{ op: "set", key: "DB_PASS", kind: "secret", value: "top-secret", revision: null }],
    });
    yield* status(secret, 200);
  }
  const added = yield* post(node, `/v1/units/${unit}/managed-files`, {
    target,
    content: `${line}={{DB_PASS}}`,
    templated: true,
  });
  yield* status(added, 201);
  return yield* as(Runtime.ManagedFile)(added.json);
});

const directoryOf = Effect.fn("directoryOf")(function* (volume: Ids.VolumeId) {
  const record = yield* (yield* ReadDb).read(VolumeRows.fetchVolume(volume));
  return yield* Effect.fromNullishOr(record.allocation?.directory);
});

const excludedFrom = Effect.fn("excludedFrom")(function* (volume: Ids.VolumeId) {
  const readDb = yield* ReadDb;
  return yield* readDb.read(managedPathsIn(volume));
});

const placesIn = Effect.fn("placesIn")(function* (volume: Ids.VolumeId) {
  const readDb = yield* ReadDb;
  return yield* readDb.read(managedPlacesIn(volume));
});

const recipeIn = (node: Node, yaml: string) =>
  post(node, "/v1/recipes", { slug: "kept", name: "Kept", yaml }).pipe(
    Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)),
  );
const revised = (node: Node, recipe: Ids.RecipeId, yaml: string) =>
  revisionAt(node.send, node.cookie, `/v1/recipes/${recipe}`, "recipe").pipe(
    Effect.flatMap((revision) =>
      node.send(`/v1/recipes/${recipe}`, {
        method: "PATCH",
        cookie: node.cookie,
        json: { yaml, revision },
      }),
    ),
    Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)),
  );

const app = (name: string, extra: Readonly<Record<string, unknown>> = {}) => ({
  name,
  kind: "app",
  limits: { cpuMillis: 1000, memoryMiB: 128, pidsLimit: 256 },
  process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
  ...extra,
});

/** What Docker was asked to make `unit`'s recorded container of, its labels left out. */
const madeOf = Effect.fn("madeOf")(function* (unit: Ids.UnitId) {
  const [row] = yield* TestAccess.select`SELECT applied_container_id FROM unit WHERE id = ${unit}`;
  const control = yield* FakeEngine.FakeEngineControl;
  const made = yield* control.created;
  const container = yield* Effect.fromOption(Arr.findFirst(made, ({ id }) => id === row?.[0]));
  const { Labels: _labels, ...rest } = container.body;
  return canonicalJson(rest);
});

/** Restarts `unit` and waits until it runs again. */
const restarted = Effect.fn("restarted")(function* (node: Node, unit: Ids.UnitId) {
  yield* powered(node, unit, "restart");
});

const renamed = Effect.fn("renamed")(function* (node: Node, name: string) {
  const url = `/v1/projects/${node.project.id}`;
  const read = yield* node.send(url, { cookie: node.cookie });
  const { project } = yield* as(Catalog.ProjectSnapshot)(read.json);
  const sent = yield* node.send(url, {
    method: "PATCH",
    cookie: node.cookie,
    json: { name, revision: project.revision },
  });
  yield* status(sent, 200);
});

/** CPU millis Docker runs `unit`'s container with. */
const liveCpu = Effect.fn("liveCpu")(function* (unit: Ids.UnitId) {
  const [row] = yield* TestAccess.select`SELECT applied_container_id FROM unit WHERE id = ${unit}`;
  const control = yield* FakeEngine.FakeEngineControl;
  const made = yield* control.created;
  const container = yield* Effect.fromOption(Arr.findFirst(made, ({ id }) => id === row?.[0]));
  const resources = yield* control.resourcesOf(container.id);
  return Math.round((resources.CpuQuota / resources.CpuPeriod) * 1000);
});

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

/** Everything a create makes, to compare before it and after its delete. */
const footprint = Effect.gen(function* () {
  return {
    units: yield* TestAccess.select`SELECT name FROM unit WHERE deleted_at IS NULL ORDER BY name`,
    volumes:
      yield* TestAccess.select`SELECT name FROM volume WHERE deleted_at IS NULL ORDER BY name`,
    allocations:
      yield* TestAccess.select`SELECT directory FROM volume_allocation WHERE released_at IS NULL ORDER BY 1`,
    ports: yield* TestAccess.select`SELECT container_port, protocol FROM unit_port ORDER BY 1`,
    claims: yield* TestAccess.select`SELECT host_port FROM port_claim ORDER BY 1`,
    mounts: yield* TestAccess.select`SELECT unit_id, volume_id FROM mount ORDER BY 1, 2`,
    variables: yield* TestAccess.select`SELECT key FROM variable ORDER BY key`,
    files: yield* TestAccess.select`SELECT target FROM managed_file ORDER BY 1`,
    removals: yield* TestAccess.select`SELECT rel_path FROM file_redaction ORDER BY 1`,
    budget: yield* TestOps.budgetHolds,
    locks: yield* TestAccess.select`SELECT resource_key FROM operation_lock ORDER BY 1`,
  };
});

const broke = Effect.succeedSome({ exitCode: 1, logs: "it broke" });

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
    chunks: [encode("tar")],
  });
});

interface Move {
  readonly label: string;
  /** The revision moved to. */
  readonly yaml: string;
  /** The game's world swapped for another volume in the same edit. */
  readonly swap: boolean;
  /** Whether the new revision's image can be pinned. */
  readonly pins: boolean;
  /** What the old world's managed file holds after the edit settled. */
  readonly old: string | null;
}

/**
 * A recipe move against the game's own managed file. The replacement volume holds a file of its
 * own at the same path: no move removes it.
 */
const MOVES: ReadonlyArray<Move> = [
  { label: "drops the file", yaml: DROPPED, swap: false, pins: true, old: REDACTED_EULA },
  {
    label: "keeps the file and swaps the world",
    yaml: STILL,
    swap: true,
    pins: true,
    old: REDACTED_EULA,
  },
  {
    label: "drops the file and swaps, unpinnable",
    yaml: DROPPED,
    swap: true,
    pins: false,
    old: "eula=true",
  },
];

layer(TestStore.platform, { buildPerTest: true })("direct changes are atomic", (it) => {
  it.effect.each(MOVES)(
    "a recipe move that $label redacts only what it read, once certain",
    (move) =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const host = yield* FakeHostControl;
          const recipe = yield* recipeIn(node, KEPT);
          const game = yield* created(node, {
            name: "game",
            kind: "game",
            recipeRevisionId: recipe.latestRevision.id,
            mounts: [{ volumeId: node.volume.id, target: "/data" }],
            variables: EULA,
            start: true,
          });
          const world = yield* directoryOf(node.volume.id);
          const oldPath = `${world}/eula.txt`;
          yield* expectFile(oldPath, "eula=true");
          const replacement = yield* volumeIn(node, node.project.id, "replacement");
          const theirs = yield* directoryOf(replacement.id);
          const theirsPath = `${theirs}/eula.txt`;
          const owner = { uid: hostUid(1000), gid: hostGid(1000) };
          yield* host.addFile(theirsPath, encode("theirs"), owner);
          const yaml = move.pins ? move.yaml : move.yaml.replace(IMAGE, MISSING);
          const next = yield* revised(node, recipe.id, yaml);
          const sent = yield* patch(node, game.id, {
            revision: game.revision,
            recipeRevisionId: next.latestRevision.id,
            ...(move.swap ? { mounts: [{ volumeId: replacement.id, target: "/data" }] } : {}),
          });
          const operation = yield* settled(sent, 200);
          assert.strictEqual(operation.state, move.pins ? "done" : "failed", operation.error ?? "");
          yield* expectFile(oldPath, move.old);
          yield* expectFile(theirsPath, "theirs");
          const after = yield* unitOf(node, game.id);
          assert.strictEqual(after.observedState, "running");
          assert.strictEqual(
            after.config?.pinnedRecipeRevisionId,
            move.pins ? next.latestRevision.id : recipe.latestRevision.id,
          );
          // A failed move leaves the server as it was: its file still its own, nothing to remove.
          yield* expectRemovals([]);
          if (move.pins) return;
          assert.deepStrictEqual(
            Arr.map(after.config?.mounts ?? [], (mount) => mount.volumeId),
            [node.volume.id],
          );
          const excluded = yield* excludedFrom(node.volume.id);
          assert.include(excluded, "eula.txt");
          // The image can be pinned now: the same edit again goes through, and only then removes.
          yield* (yield* FakeEngine.FakeEngineControl).addImage(MISSING);
          const retried = yield* patch(node, game.id, {
            revision: after.revision,
            recipeRevisionId: next.latestRevision.id,
          });
          const done = yield* settled(retried, 200);
          assert.strictEqual(done.state, "done", done.error ?? "");
          yield* expectFile(oldPath, REDACTED_EULA);
          yield* expectFile(theirsPath, "theirs");
          yield* expectRemovals([]);
        }),
      ),
  );

  it.effect("keeps one server's file per place in a volume, and its delete redacts its own", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const shared = yield* volumeIn(node, node.project.id, "shared");
        const directory = yield* directoryOf(shared.id);
        const mounted = { mounts: [{ volumeId: shared.id, target: "/data" }] };
        const first = yield* created(node, app("first", mounted));
        const second = yield* created(node, app("second", mounted));
        const file = (unit: Ids.UnitId, target: string, content: string, templated = false) =>
          post(node, `/v1/units/${unit}/managed-files`, { target, content, templated });
        const secret = yield* post(node, `/v1/units/${first.id}/variables`, {
          edits: [
            { op: "set", key: "DB_PASS", kind: "secret", value: "top-secret", revision: null },
          ],
        });
        yield* status(secret, 200);
        const rendered = yield* file(first.id, "/data/secret.env", "DB_PASS={{DB_PASS}}", true);
        yield* status(rendered, 201);
        const theirs = yield* file(second.id, "/data/other.conf", "theirs");
        yield* status(theirs, 201);
        const taken = yield* file(second.id, "/data/secret.env", "mine");
        yield* status(taken, 409);
        assert.deepInclude(taken.json, {
          code: "managed_file_conflict",
          detail: "first already manages secret.env in shared. Use another path.",
        });
        // Another mount point of the same volume names the same place.
        const elsewhere = yield* created(node, app("elsewhere"));
        const remount = yield* patch(node, elsewhere.id, {
          revision: elsewhere.revision,
          mounts: [{ volumeId: shared.id, target: "/srv" }],
        });
        yield* savedDirectly(remount);
        const again = yield* file(elsewhere.id, "/srv/secret.env", "mine");
        yield* status(again, 409);
        for (const unit of [first.id, second.id]) {
          yield* powered(node, unit, "start");
        }
        yield* expectFile(`${directory}/secret.env`, "DB_PASS=top-secret");
        yield* expectFile(`${directory}/other.conf`, "theirs");
        const placed = yield* placesIn(shared.id);
        assert.deepStrictEqual(placed, [
          { path: "other.conf", secret: false },
          { path: "secret.env", secret: true },
        ]);

        const deleted = yield* remove(node, first.id);
        yield* deletedWhole(deleted);
        yield* expectFile(`${directory}/secret.env`, "DB_PASS=<REDACTED_BY_ALLOCO>");
        yield* expectFile(`${directory}/other.conf`, "theirs");
        const left = yield* placesIn(shared.id);
        assert.deepStrictEqual(left, [{ path: "other.conf", secret: false }]);
        yield* expectRemovals([]);
      }),
    ),
  );

  it.effect("keeps a secret out of backups while it will not redact, until a removal does", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const host = yield* FakeHostControl;
        const world = yield* volumeIn(node, node.project.id, "files");
        const directory = yield* directoryOf(world.id);
        const mounted = { mounts: [{ volumeId: world.id, target: "/data" }] };
        const unit = yield* created(node, app("writer", mounted));
        const file = yield* secretFile(node, unit.id, "/data/app.conf", "a");
        yield* secretFile(node, unit.id, "/data/other.conf", "b");
        yield* powered(node, unit.id, "start");
        yield* expectFile(`${directory}/app.conf`, "a=top-secret");
        yield* host.failWrites(directory, "EIO");

        // Its record is gone, as asked; its secret stays on disk, and out of backups.
        const dropped = yield* node.send(
          `/v1/units/${unit.id}/managed-files/${file.id}?revision=${file.revision}`,
          { method: "DELETE", cookie: node.cookie },
        );
        yield* status(dropped, 204);
        yield* expectFile(`${directory}/app.conf`, "a=top-secret");
        const kept = yield* excludedFrom(world.id);
        assert.deepStrictEqual(kept, ["app.conf", "other.conf"]);

        // An edit that is saved but cannot redact what it dropped: saved, and still out of backups.
        const current = yield* unitOf(node, unit.id);
        const unmount = yield* patch(node, unit.id, { revision: current.revision, mounts: [] });
        yield* savedDirectly(unmount);
        yield* expectFile(`${directory}/other.conf`, "b=top-secret");
        const still = yield* excludedFrom(world.id);
        assert.deepStrictEqual(still, ["app.conf", "other.conf"]);
        yield* expectRemovals([["app.conf"], ["other.conf"]]);

        // The host writes again: the server's next removal, its delete, redacts both, and backups
        // have them back.
        yield* host.failWrites(directory, undefined);
        const deleted = yield* remove(node, unit.id);
        yield* deletedWhole(deleted);
        yield* expectFile(`${directory}/app.conf`, "a=<REDACTED_BY_ALLOCO>");
        yield* expectFile(`${directory}/other.conf`, "b=<REDACTED_BY_ALLOCO>");
        const none = yield* excludedFrom(world.id);
        assert.deepStrictEqual(none, []);
        yield* expectRemovals([]);
      }),
    ),
  );

  it.effect("redacts on the watcher's next pass what a saved edit could not", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const host = yield* FakeHostControl;
        const watcher = yield* EngineWatcher;
        const world = yield* volumeIn(node, node.project.id, "files");
        const directory = yield* directoryOf(world.id);
        const mounted = { mounts: [{ volumeId: world.id, target: "/data" }] };
        const unit = yield* created(node, app("writer", mounted));
        yield* secretFile(node, unit.id, "/data/app.conf", "a");
        yield* powered(node, unit.id, "start");
        yield* expectFile(`${directory}/app.conf`, "a=top-secret");

        yield* host.failWrites(directory, "EIO");
        const current = yield* unitOf(node, unit.id);
        const unmount = yield* patch(node, unit.id, { revision: current.revision, mounts: [] });
        yield* savedDirectly(unmount);
        yield* watcher.reconcile;
        yield* expectFile(`${directory}/app.conf`, "a=top-secret");
        yield* expectRemovals([["app.conf"]]);

        // The host writes again: no request to the server needed.
        yield* host.failWrites(directory, undefined);
        yield* watcher.reconcile;
        yield* expectFile(`${directory}/app.conf`, "a=<REDACTED_BY_ALLOCO>");
        yield* expectRemovals([]);
      }),
    ),
  );

  it.effect("refuses starting after a server whose delete is under way, then deletes it", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const doomed = yield* created(node, app("doomed", { start: true }));
        const other = yield* created(node, app("other"));
        const control = yield* FakeEngine.FakeEngineControl;
        const container = yield* TestLifecycle.containerOf(doomed.id);
        // Its stop waits on the process: the delete is accepted and has not retired it yet.
        yield* control.ignoreStopSignal(container);
        const deleting = yield* remove(node, doomed.id);
        yield* status(deleting, 202);
        const after = yield* patch(node, other.id, {
          revision: other.revision,
          startsAfter: [doomed.id],
        });
        yield* status(after, 422);
        assert.deepInclude(after.json, {
          code: "invalid_dependency",
          detail: "doomed is being deleted. Pick another server to start after.",
        });
        yield* control.exit(container, { exitCode: 0 });
        yield* deletedWhole(deleting);
      }),
    ),
  );

  it.effect("needs a restart exactly when what a container would run differs from what runs", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const other = yield* created(node, app("other", { start: true }));
        const extra = yield* volumeIn(node, node.project.id, "extra");
        const unit = yield* created(node, app("web", { start: true }));
        const recipe = yield* recipeIn(node, KEPT);
        const game = yield* created(node, {
          name: "game",
          kind: "game",
          recipeRevisionId: recipe.latestRevision.id,
          mounts: [{ volumeId: node.volume.id, target: "/data" }],
          variables: EULA,
          start: true,
        });
        const control = yield* FakeEngine.FakeEngineControl;
        const variables = (scope: string, key: string, value: string) =>
          post(node, `/v1/${scope}/variables`, {
            edits: [{ op: "set", key, kind: "value", value, revision: null }],
          }).pipe(Effect.flatMap((sent) => status(sent, 200)));
        const editing = (json: Readonly<Record<string, unknown>>) =>
          Effect.asVoid(edited(node, unit.id, json));
        const limits = (cpuMillis: number) => ({
          limits: { cpuMillis, memoryMiB: 512, pidsLimit: 256 },
        });
        const saveInVolume = post(node, `/v1/units/${unit.id}/managed-files`, {
          target: "/data/game.conf",
          content: "password={{GAME_PASSWORD}}",
          templated: true,
        }).pipe(
          Effect.tap((sent) => status(sent, 201)),
          Effect.flatMap((sent) => as(Runtime.ManagedFile)(sent.json)),
        );
        let inVolume: Runtime.ManagedFile | undefined;

        // Changes the container is not made of: no restart needed, and the next one makes the same.
        yield* variables(`units/${unit.id}`, "MODE", "unit");
        yield* restarted(node, unit.id);
        const noRestart = [
          {
            label: "a move to a revision with the same runtime",
            id: game.id,
            change: Effect.gen(function* () {
              const next = yield* revised(node, recipe.id, STILL);
              yield* edited(node, game.id, { recipeRevisionId: next.latestRevision.id });
            }),
          },
          { label: "start order", id: unit.id, change: editing({ startsAfter: [other.id] }) },
          {
            label: "a port kept inside the project",
            id: unit.id,
            change: post(node, `/v1/units/${unit.id}/ports`, {
              containerPort: 8080,
              protocol: "tcp",
            }).pipe(Effect.flatMap((sent) => status(sent, 201))),
          },
          {
            label: "its project renamed, with no template to fill it in",
            id: unit.id,
            change: renamed(node, "renamed-project"),
          },
          {
            label: "a project variable it overrides",
            id: unit.id,
            change: variables(`projects/${node.project.id}`, "MODE", "project"),
          },
        ];
        for (const row of noRestart) {
          yield* TestLifecycle.started(row.id);
          const before = yield* madeOf(row.id);
          yield* row.change;
          assert.isFalse((yield* unitOf(node, row.id)).config?.pendingRestart, row.label);
          yield* restarted(node, row.id);
          const after = yield* madeOf(row.id);
          assert.strictEqual(after, before, `${row.label}: same container`);
        }

        // Changes it is made of need a restart that names them, except limits Docker took live.
        const named = (...reasons: ReadonlyArray<Catalog.PendingRestartReason>) => reasons;
        const rows = [
          { label: "memory Docker took", change: editing(limits(1000)), reasons: [] },
          { label: "limits Docker took", change: editing(limits(800)), reasons: [] },
          {
            label: "process & mounts",
            change: editing({
              name: "renamed",
              process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve", "--x"] },
              mounts: [{ volumeId: extra.id, target: "/data" }],
            }),
            reasons: named("process", "mounts"),
          },
          {
            label: "a file whose template fills in the project's name",
            change: post(node, `/v1/units/${unit.id}/managed-files`, {
              target: "/etc/project.conf",
              content: "project={{ALLOCO_PROJECT}}",
              templated: true,
            }).pipe(Effect.flatMap((sent) => status(sent, 201))),
            reasons: named("files"),
          },
          {
            label: "its project renamed, which that template fills in",
            change: renamed(node, "renamed-again"),
            reasons: named("files"),
          },
          {
            label: "a secret-holding file a start writes into its volume",
            change: post(node, `/v1/units/${unit.id}/variables`, {
              edits: [
                { op: "set", key: "GAME_PASSWORD", kind: "secret", value: "s3", revision: null },
              ],
            }).pipe(
              Effect.flatMap((sent) => status(sent, 200)),
              Effect.andThen(saveInVolume),
              Effect.map((file) => (inVolume = file)),
            ),
            reasons: named("variables", "files"),
          },
          {
            label: "that file dropped, which redacts it",
            change: Effect.gen(function* () {
              const file = yield* Effect.fromNullishOr(inVolume);
              const sent = yield* node.send(
                `/v1/units/${unit.id}/managed-files/${file.id}?revision=${file.revision}`,
                { method: "DELETE", cookie: node.cookie },
              );
              yield* status(sent, 204);
            }),
            reasons: named(),
          },
          {
            label: "the same file saved again, which only a start writes back",
            change: Effect.asVoid(saveInVolume),
            reasons: named("files"),
          },
          {
            label: "a project variable it reads",
            change: variables(`projects/${node.project.id}`, "REGION", "eu"),
            reasons: named("variables"),
          },
          {
            label: "limits Docker refused",
            change: Effect.gen(function* () {
              const current = yield* unitOf(node, unit.id);
              yield* control.failNext("update container");
              const sent = yield* patch(node, unit.id, {
                revision: current.revision,
                ...limits(500),
              });
              const operation = yield* settled(sent, 200);
              assert.notStrictEqual(operation.state, "done");
              const cpu = yield* liveCpu(unit.id);
              assert.strictEqual(cpu, 800);
              const saved = yield* unitOf(node, unit.id);
              assert.strictEqual(saved.limits.cpuMillis, 500);
              yield* TestLifecycle.engineUp(false);
            }),
            reasons: named("limits_live_failed"),
            keep: true,
          },
          {
            label: "the same limits again, which Docker takes",
            change: Effect.gen(function* () {
              yield* editing(limits(500));
              const cpu = yield* liveCpu(unit.id);
              assert.strictEqual(cpu, 500);
            }),
            reasons: named(),
          },
        ];
        for (const row of rows) {
          yield* row.change;
          const after = yield* unitOf(node, unit.id);
          assert.deepStrictEqual(after.config?.pendingRestartReasons, row.reasons, row.label);
          const restart = row.reasons.length > 0;
          assert.strictEqual(after.config?.pendingRestart, restart, row.label);
          if (!restart || ("keep" in row && row.keep)) continue;
          yield* powered(node, unit.id, "restart");
          assert.isFalse(
            (yield* unitOf(node, unit.id)).config?.pendingRestart,
            `${row.label}, once restarted`,
          );
        }
        // Stopping clears it: a stopped server starts with what is saved.
        yield* variables(`projects/${node.project.id}`, "STOPPED_VAR", "1");
        assert.isTrue((yield* unitOf(node, unit.id)).config?.pendingRestart);
        yield* powered(node, unit.id, "stop");
        assert.isFalse((yield* unitOf(node, unit.id)).config?.pendingRestart);
        yield* powered(node, unit.id, "start");
        assert.isFalse((yield* unitOf(node, unit.id)).config?.pendingRestart);
      }),
    ),
  );

  it.effect("saves every kind of server back as it reads without a write or an operation", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withNamedImage;
        const built = yield* post(node, `/v1/projects/${node.project.id}/builds`, {
          repository: "https://github.com/acme/app",
          ref: "main",
        }).pipe(Effect.flatMap((sent) => decodeAccepted(sent.json)));
        const finished = yield* ended(built.operationId);
        assert.strictEqual(finished.state, "done");
        const [build] = (yield* (yield* Builds).list(node.admin, node.project.id)).value;
        const kinds = [
          {
            name: "game",
            kind: "game",
            recipeRevisionId: node.revision,
            mounts: [{ volumeId: node.volume.id, target: "/data" }],
          },
          {
            name: "registry",
            kind: "app",
            startsAfter: [],
            process: {
              image: IMAGE,
              user: { uid: 1000, gid: 1000 },
              cmd: ["serve"],
              tmpfs: [{ path: "/run/app" }, { path: "/cache", sizeMiB: 8, mode: "0755" }],
            },
          },
          {
            name: "image-user",
            kind: "app",
            process: { image: NAMED },
            mounts: [{ create: { name: "data", capBytes: 64 * MiB }, target: "/app/data" }],
          },
          { name: "built", kind: "app", process: { buildId: build?.id } },
        ];
        const operations = TestAccess.select`SELECT count(*) FROM operation`;
        for (const json of kinds) {
          const unit = yield* created(node, { ...json, start: true });
          const config = yield* Effect.fromNullishOr(unit.config);
          const before = yield* operations;
          const sent = yield* patch(node, unit.id, {
            revision: unit.revision,
            name: unit.name,
            limits: unit.limits,
            startsAfter: unit.startsAfter,
            process: config.process,
            mounts: config.mounts,
            ...(config.pinnedRecipeRevisionId === null
              ? {}
              : { recipeRevisionId: config.pinnedRecipeRevisionId }),
          });
          yield* status(sent, 200);
          const saved = yield* changeOf(sent);
          assert.deepStrictEqual(
            [saved.operationId, saved.unit.revision],
            [null, unit.revision],
            json.name,
          );
          assert.isFalse(saved.unit.config?.pendingRestart, json.name);
          assert.deepStrictEqual(saved.unit.config?.process, config.process, json.name);
          const after = yield* operations;
          assert.deepStrictEqual(after, before, json.name);
        }
      }),
    ),
  );

  it.effect("answers a repeat with its running operation and refuses any other request busy", () =>
    Effect.gen(function* () {
      const pinning = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          yield* withNamedImage;
          const unit = yield* created(node, app("web"));
          const first = {
            revision: unit.revision,
            name: "first",
            process: { image: NAMED, user: null },
          };
          const sent = yield* patch(node, unit.id, first);
          yield* status(sent, 200);
          const change = yield* changeOf(sent);
          const running = yield* Effect.fromNullishOr(change.operationId);
          yield* Deferred.await(pinning);
          const repeat = yield* patch(node, unit.id, first);
          yield* status(repeat, 200);
          const repeated = yield* changeOf(repeat);
          assert.strictEqual(repeated.operationId, running);
          const others = [
            ["another edit", patch(node, unit.id, { ...first, name: "second" })],
            ["the same edit at another revision", patch(node, unit.id, { ...first, revision: 7 })],
            ["a delete", remove(node, unit.id)],
          ] as const;
          for (const [label, request] of others) {
            const answer = yield* request;
            assert.strictEqual(answer.status, 409, label);
            assert.deepInclude(answer.json, { operations: [running] }, label);
          }
          yield* Deferred.succeed(release, undefined);
          const done = yield* ended(running);
          assert.strictEqual(done.state, "done");
          const saved = yield* unitOf(node, unit.id);
          assert.strictEqual(saved.name, "first");
        }),
        {
          onHelper: (body) =>
            body.Cmd?.[0] === "resolve-user"
              ? Deferred.succeed(pinning, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(Option.none()),
                )
              : Effect.succeedNone,
        },
      );
    }),
  );

  it.effect("deletes whole a server whose setup failed: nothing its create made is left", () => {
    // While seeds fail, a create's setup fails after its server and volume exist.
    const seeding = { fail: true };
    return booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withNamedImage;
        yield* seedsData;
        yield* (yield* Organisations).addPortRange(node.admin, node.org, {
          fromPort: 32000,
          toPort: 32001,
        });
        const host = yield* FakeHostControl;
        const doomed = (name: string, hostPort: number) =>
          post(node, `/v1/projects/${node.project.id}/units`, {
            name,
            kind: "app",
            process: { image: NAMED },
            mounts: [{ create: { name: `${name}-data`, capBytes: 64 * MiB }, target: "/app/data" }],
            ports: [{ containerPort: 8080, protocol: "tcp", hostPort }],
            start: true,
          }).pipe(Effect.flatMap(changeOf));
        const volumeOf = Effect.fn("volumeOf")(function* (unit: Ids.UnitId) {
          const read = yield* unitOf(node, unit);
          return yield* Effect.fromNullishOr(read.config?.mounts[0]);
        });
        const before = yield* footprint;

        const made = yield* doomed("doomed", 32000);
        const failed = yield* ended(made.operationId);
        assert.strictEqual(failed.state, "failed");
        const visible = yield* unitOf(node, made.unit.id);
        assert.strictEqual(visible.setup?.state, "failed");
        const volume = yield* volumeOf(made.unit.id);
        const directory = yield* directoryOf(volume.volumeId);
        const kept = yield* host.entry(directory);
        assert.strictEqual(kept?.type, "directory");
        const claims = yield* TestAccess.select`SELECT host_port FROM port_claim`;
        assert.deepStrictEqual(claims, [[32000]]);
        const deleted = yield* remove(node, made.unit.id);
        yield* deletedWhole(deleted);
        const after = yield* footprint;
        assert.deepStrictEqual(after, before);
        const gone = yield* host.entry(directory);
        assert.isUndefined(gone);

        // A volume another server mounts since stays: only the server goes.
        const second = yield* doomed("kept", 32001);
        const secondFailed = yield* ended(second.operationId);
        assert.strictEqual(secondFailed.state, "failed");
        const shared = yield* volumeOf(second.unit.id);
        seeding.fail = false;
        yield* created(node, {
          name: "reader",
          kind: "app",
          process: { image: NAMED },
          mounts: [{ volumeId: shared.volumeId, target: "/app/data" }],
        });
        const deletedKept = yield* remove(node, second.unit.id);
        yield* deletedWhole(deletedKept);
        const volumes =
          yield* TestAccess.select`SELECT name FROM volume WHERE deleted_at IS NULL ORDER BY 1`;
        assert.deepStrictEqual(volumes, [["kept-data"], ["world"]]);
      }),
      {
        onHelper: (body) => (seeding.fail && body.Cmd?.[0] === "seed" ? broke : Effect.succeedNone),
      },
    );
  });

  it.effect("leaves a place another server manages since, when its old removal comes due", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const host = yield* FakeHostControl;
        const shared = yield* volumeIn(node, node.project.id, "shared");
        const directory = yield* directoryOf(shared.id);
        const mounted = { mounts: [{ volumeId: shared.id, target: "/data" }] };
        const first = yield* created(node, app("first", mounted));
        const second = yield* created(node, app("second", mounted));
        const record = yield* secretFile(node, first.id, "/data/app.conf", "first");
        yield* powered(node, first.id, "start");
        yield* expectFile(`${directory}/app.conf`, "first=top-secret");
        // Its record goes; the host will not write the file, so its redaction stays pending.
        yield* host.failWrites(directory, "EIO");
        const dropped = yield* node.send(
          `/v1/units/${first.id}/managed-files/${record.id}?revision=${record.revision}`,
          { method: "DELETE", cookie: node.cookie },
        );
        yield* status(dropped, 204);
        yield* host.failWrites(directory, undefined);
        // The place is free in the catalog: another server takes it and writes its own there.
        const theirs = yield* post(node, `/v1/units/${second.id}/managed-files`, {
          target: "/data/app.conf",
          content: "second",
        });
        yield* status(theirs, 201);
        yield* powered(node, second.id, "start");
        yield* expectFile(`${directory}/app.conf`, "second");
        // The first server's next removal, its delete, comes due now.
        const deleted = yield* node.send(`/v1/units/${first.id}`, {
          method: "DELETE",
          cookie: node.cookie,
        });
        yield* status(deleted, 202);
        const accepted = yield* decodeAccepted(deleted.json);
        const gone = yield* (yield* OperationRunner).awaitOperation(accepted.operationId);
        assert.strictEqual(gone.state, "done", gone.error ?? "");
        // Theirs since: left alone.
        yield* expectFile(`${directory}/app.conf`, "second");
        yield* expectRemovals([]);
      }),
    ),
  );

  it.effect("redacts a dropped secret whatever was written over it, and leaves a plain file", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const host = yield* FakeHostControl;
        const shared = yield* volumeIn(node, node.project.id, "shared");
        const directory = yield* directoryOf(shared.id);
        const mounted = { mounts: [{ volumeId: shared.id, target: "/data" }], start: true };
        const first = yield* created(node, app("first", mounted));
        yield* created(node, app("second", mounted));
        yield* secretFile(node, first.id, "/data/app.conf", "first");
        const plain = yield* post(node, `/v1/units/${first.id}/managed-files`, {
          target: "/data/plain.conf",
          content: "plain",
        });
        yield* status(plain, 201);
        yield* restarted(node, first.id);
        yield* expectFile(`${directory}/app.conf`, "first=top-secret");
        // Its delete cannot write the file: the redaction waits for the watcher's next pass.
        yield* host.failWrites(directory, "EIO");
        const deleted = yield* node.send(`/v1/units/${first.id}`, {
          method: "DELETE",
          cookie: node.cookie,
        });
        yield* status(deleted, 202);
        const accepted = yield* decodeAccepted(deleted.json);
        yield* (yield* OperationRunner).awaitOperation(accepted.operationId);
        yield* host.failWrites(directory, undefined);
        yield* expectRemovals([["app.conf"]]);
        // Meanwhile the server rewrote it, the secret still in there.
        yield* host.addFile(`${directory}/app.conf`, encode("edited\nfirst=top-secret"), {
          uid: hostUid(1000),
          gid: hostGid(1000),
        });
        yield* (yield* EngineWatcher).reconcile;
        yield* expectFile(`${directory}/app.conf`, "first=<REDACTED_BY_ALLOCO>");
        yield* expectFile(`${directory}/plain.conf`, "plain");
        yield* expectRemovals([]);
      }),
    ),
  );
});
