/**
 * A direct change on one server: it destroys nothing until it can no longer fail, and then only
 * what it read; what is saved, what runs and "restart needed" agree; an answered request did
 * what it asked.
 */
import { Catalog, type Ids, Runtime } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Organisations } from "@alloco/server/access/Organisations.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, type Sent } from "@alloco/server/api/TestHttp.ts";
import { managedPathsIn } from "@alloco/server/storage/ManagedFilePlacement.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  created,
  decodeAccepted,
  directoryOf,
  edited,
  ended,
  expectFile,
  IMAGE,
  NAMED,
  type Node,
  powered,
  seedsData,
  status,
  unitOf,
  volumeIn,
  withNamedImage,
  onNode,
} from "#TestNode.ts";

const MiB = 1024 * 1024;

const patch = (node: Node, unit: Ids.UnitId, json: unknown) =>
  node.send.patch(`/api/units/${unit}`, node.cookie, json);
const post = (node: Node, path: string, json?: unknown) =>
  node.send(path, { method: "POST", cookie: node.cookie, ...(json === undefined ? {} : { json }) });
const remove = (node: Node, unit: Ids.UnitId) =>
  node.send.delete(`/api/units/${unit}`, node.cookie);
const changeOf = (sent: Sent) => as(Catalog.UnitChange)(sent.json);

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
  const listed = yield* node.send.get(`/api/units/${unit}/variables`, node.cookie);
  const current = yield* as(Catalog.VariableList)(listed.json);
  if (!current.variables.some((one) => one.key === "DB_PASS")) {
    const secret = yield* post(node, `/api/units/${unit}/variables`, {
      edits: [{ op: "set", key: "DB_PASS", kind: "secret", value: "top-secret", revision: null }],
    });
    yield* status(secret, 200);
  }
  const added = yield* post(node, `/api/units/${unit}/managed-files`, {
    target,
    content: `${line}={{DB_PASS}}`,
  });
  yield* status(added, 201);
  return yield* as(Runtime.ManagedFile)(added.json);
});

const excludedFrom = Effect.fn("excludedFrom")(function* (volume: Ids.VolumeId) {
  const readDb = yield* ReadDb;
  return yield* readDb.read(managedPathsIn(volume));
});

const app = (name: string, extra: Readonly<Record<string, unknown>> = {}) => ({
  name,
  kind: "app",
  limits: { cpuMillis: 1000, memoryMiB: 128, pidsLimit: 256 },
  process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
  ...extra,
});

const renamed = Effect.fn("renamed")(function* (node: Node, name: string) {
  const url = `/api/projects/${node.project.id}`;
  const read = yield* node.send.get(url, node.cookie);
  const { project } = yield* as(Catalog.ProjectSnapshot)(read.json);
  const sent = yield* node.send.patch(url, node.cookie, { name, revision: project.revision });
  yield* status(sent, 200);
});

/** CPU millis the engine runs `unit`'s container with. */
const liveCpu = Effect.fn("liveCpu")(function* (unit: Ids.UnitId) {
  const [row] = yield* TestAccess.select`SELECT applied_container_id FROM unit WHERE id = ${unit}`;
  const control = yield* FakeEngine.FakeEngineControl;
  const made = yield* control.created;
  const container = yield* Effect.fromOption(Arr.findFirst(made, ({ id }) => id === row?.[0]));
  const limits = yield* control.limitsOf(container.id);
  return Math.round((limits.cpuQuotaMicros / limits.cpuPeriodMicros) * 1000);
});

const broke = Effect.succeedSome({ exitCode: 1, logs: "it broke" });

layer(TestStore.platform, { buildPerTest: true })("direct changes are atomic", (it) => {
  it.effect("keeps one server's file per place in a volume, and its delete redacts its own", () =>
    onNode(function* (node) {
      const shared = yield* volumeIn(node, node.project.id, "shared");
      const directory = yield* directoryOf(shared.id);
      const mounted = { mounts: [{ volumeId: shared.id, target: "/data" }] };
      const first = yield* created(node, app("first", mounted));
      const second = yield* created(node, app("second", mounted));
      const file = (unit: Ids.UnitId, target: string, content: string) =>
        post(node, `/api/units/${unit}/managed-files`, { target, content });
      const secret = yield* post(node, `/api/units/${first.id}/variables`, {
        edits: [{ op: "set", key: "DB_PASS", kind: "secret", value: "top-secret", revision: null }],
      });
      yield* status(secret, 200);
      const rendered = yield* file(first.id, "/data/secret.env", "DB_PASS={{DB_PASS}}");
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
      const placed = yield* excludedFrom(shared.id);
      assert.deepStrictEqual(placed, ["other.conf", "secret.env"]);

      const deleted = yield* remove(node, first.id);
      yield* deletedWhole(deleted);
      const engine = yield* Engine;
      const containers = yield* engine.listContainers({ "alloco.unit": first.id });
      assert.deepStrictEqual(containers, [], "its container is gone once its delete is done");
      yield* expectFile(`${directory}/secret.env`, "DB_PASS=<REDACTED_BY_ALLOCO>");
      yield* expectFile(`${directory}/other.conf`, "theirs");
      const left = yield* excludedFrom(shared.id);
      assert.deepStrictEqual(left, ["other.conf"]);
      yield* expectRemovals([]);
    }),
  );

  it.effect("keeps a secret out of backups while it will not redact, until a removal does", () =>
    onNode(function* (node) {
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
      const dropped = yield* node.send.delete(
        `/api/units/${unit.id}/managed-files/${file.id}?revision=${file.revision}`,
        node.cookie,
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
  );

  it.effect("needs a restart exactly when what a container would run differs from what runs", () =>
    onNode(function* (node) {
      const extra = yield* volumeIn(node, node.project.id, "extra");
      const unit = yield* created(node, app("web", { start: true }));
      const control = yield* FakeEngine.FakeEngineControl;
      const variables = (scope: string, key: string, value: string) =>
        post(node, `/api/${scope}/variables`, {
          edits: [{ op: "set", key, kind: "value", value, revision: null }],
        }).pipe(Effect.flatMap((sent) => status(sent, 200)));
      const editing = (json: Readonly<Record<string, unknown>>) =>
        Effect.asVoid(edited(node, unit.id, json));
      const limits = (cpuMillis: number) => ({
        limits: { cpuMillis, memoryMiB: 512, pidsLimit: 256 },
      });
      // Changes it is made of need a restart that names them, except limits the engine took live.
      const named = (...reasons: ReadonlyArray<Catalog.PendingRestartReason>) => reasons;
      const rows = [
        {
          label: "a renamed project reaches the shell even without templates",
          change: renamed(node, "renamed-project"),
          reasons: named("variables"),
        },
        { label: "limits the engine took", change: editing(limits(800)), reasons: [] },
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
          change: post(node, `/api/units/${unit.id}/managed-files`, {
            target: "/etc/project.conf",
            content: "project={{ALLOCO_PROJECT}}",
          }).pipe(Effect.flatMap((sent) => status(sent, 201))),
          reasons: named("files"),
        },
        {
          label: "a project variable it reads",
          change: variables(`projects/${node.project.id}`, "REGION", "eu"),
          reasons: named("variables"),
        },
        {
          label: "limits the engine refused",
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
            yield* TestLifecycle.engineUp;
          }),
          reasons: named("limits_live_failed"),
          keep: true,
        },
        {
          label: "the same limits again, which the engine takes",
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
  );

  it.effect("answers a repeat with its running operation and refuses any other request busy", () =>
    Effect.gen(function* () {
      const pinning = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* onNode(
        function* (node) {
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
        },
        {
          onHelper: (resolved) =>
            resolved.process.cmd?.[0] === "resolve-user"
              ? Deferred.succeed(pinning, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(Option.none()),
                )
              : Effect.succeedNone,
        },
      );
    }),
  );

  it.effect("deletes a server whose setup failed, and leaves the volume its create made", () => {
    // While seeds fail, a create's setup fails after its server and volume exist.
    const seeding = { fail: true };
    return onNode(
      function* (node) {
        yield* withNamedImage;
        yield* seedsData;
        yield* (yield* Organisations).addPortRange(node.admin, node.org, {
          fromPort: 32000,
          toPort: 32001,
        });
        const host = yield* FakeHostControl;
        const doomed = (name: string, hostPort: number) =>
          post(node, `/api/projects/${node.project.id}/units`, {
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
        const claimed = yield* TestAccess.select`SELECT host_port FROM port_claim`;
        assert.deepStrictEqual(claimed, []);
        const volumes =
          yield* TestAccess.select`SELECT name FROM volume WHERE deleted_at IS NULL ORDER BY 1`;
        assert.deepStrictEqual(volumes, [["doomed-data"], ["world"]]);
      },
      {
        onHelper: (resolved) =>
          seeding.fail && resolved.process.cmd?.[0] === "seed" ? broke : Effect.succeedNone,
      },
    );
  });
});
