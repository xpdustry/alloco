import { Backups as BackupTypes, Catalog, Ids, Runtime } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { select } from "@alloco/server/access/TestAccess.ts";
import { as, type Sent } from "@alloco/server/api/TestHttp.ts";
import { Backups } from "@alloco/server/backups/BackupService.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { Volumes } from "@alloco/server/storage/VolumeService.ts";
import * as VolumeUse from "@alloco/server/storage/VolumeUse.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import { findLost } from "@alloco/server/units/LostVolumes.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  booted,
  created,
  decodeAccepted,
  directoryOf,
  game,
  IMAGE,
  isOperationId,
  type Node,
  powered,
  setUp,
  unitOf,
} from "#TestNode.ts";

const APP = {
  name: "other",
  kind: "app",
  process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
};
const LEVEL = "/data/level.dat";

/** Long enough for the node to notice a change and act on it. */
const later = Effect.replicateEffect(TestClock.adjust("250 millis"), 40, { discard: true });

/** `gone` leaves no server that mounts the volume: only then can somebody delete it. */
type Servers = "running" | "stopped" | "gone";

const unpreparedVolume = Effect.fn("unpreparedVolume")(function* (node: Node) {
  const sent = yield* node.send(`/v1/projects/${node.project.id}/volumes`, {
    method: "POST",
    cookie: node.cookie,
    json: { name: "new", capBytes: 64 * 1024 * 1024, ownerUid: 1000, ownerGid: 1000 },
  });
  const volume = yield* as(Runtime.Volume)(sent.json);
  return volume.id;
});

/** The server that mounts the volume. An unprepared volume stays so: its preparation fails. */
const mounting = Effect.fn("mounting")(function* (
  servers: Servers,
  fresh: boolean,
  node: Node,
  volume: Ids.VolumeId,
) {
  const json = { ...game(node), mounts: [{ volumeId: volume, target: "/data" }] };
  if (!fresh) {
    const unit = yield* created(node, json);
    return servers === "stopped" ? yield* powered(node, unit.id, "stop") : unit;
  }
  const control = yield* FakeEngineControl;
  const runner = yield* OperationRunner;
  yield* control.failNext("create volume", 1, "server");
  const path = `/v1/projects/${node.project.id}/units`;
  const sent = yield* node.send(path, { method: "POST", cookie: node.cookie, json });
  const change = yield* as(Catalog.UnitChange)(sent.json);
  if (change.operationId !== null) yield* runner.awaitOperation(change.operationId);
  return change.unit;
});

const arranged = Effect.fn("arranged")(function* (
  servers: Servers,
  fresh: boolean,
  diskFull: Ref.Ref<boolean>,
) {
  const node = yield* setUp();
  const control = yield* FakeEngineControl;
  const host = yield* FakeHostControl;
  const runner = yield* OperationRunner;
  const post = (path: string, json?: unknown) =>
    node.send(path, { method: "POST", cookie: node.cookie, ...(json !== undefined && { json }) });

  const directory = yield* directoryOf(node.volume.id);
  yield* host.addFile(`${directory}/level.dat`, new TextEncoder().encode("world"));
  const taken = yield* post(`/v1/volumes/${node.volume.id}/backups`);
  const { operationId } = yield* decodeAccepted(taken.json);
  yield* runner.awaitOperation(operationId);
  const listed = yield* node.send(`/v1/projects/${node.project.id}/backups`, {
    cookie: node.cookie,
  });
  const { backups } = yield* as(BackupTypes.BackupList)(listed.json);
  const backup = yield* Effect.fromNullishOr(backups[0]?.id);

  const other = yield* created(node, { ...APP, start: true });
  const idle = yield* created(node, { ...APP, name: "idle", start: false });
  const volume = fresh ? yield* unpreparedVolume(node) : node.volume.id;
  const writer = servers === "gone" ? other : yield* mounting(servers, fresh, node, volume);
  return {
    node,
    control,
    host,
    runner,
    post,
    directory,
    diskFull,
    volume,
    backup,
    writer,
    other,
    idle,
  };
});
type Context = Effect.Success<ReturnType<typeof arranged>>;

const Problem = Schema.Struct({ type: Schema.String, code: Schema.optional(Schema.String) });
const Accepted = Schema.Struct({ operationId: Schema.optional(Schema.NullOr(Schema.String)) });

/** The refusal of a request, by the names the table uses. */
const refusalOf = Effect.fn("refusalOf")(function* (sent: Sent) {
  if (sent.status < 400) return null;
  if (sent.status >= 500) return "fails";
  const problem = yield* as(Problem)(sent.json);
  if (problem.type.endsWith("/busy")) return "busy";
  return problem.type.endsWith("/not-found") ? "not_found" : (problem.code ?? problem.type);
});

const said = <E, R>(request: Effect.Effect<Sent, E, R>) =>
  request.pipe(
    Effect.flatMap(refusalOf),
    Effect.map((refusal) => refusal ?? "allow"),
  );

const outcomeOf = Effect.fn("outcomeOf")(function* (operation: Ids.OperationId) {
  const runner = yield* OperationRunner;
  const end = yield* runner.awaitOperation(operation);
  return end.state === "done" ? "allow" : "fails";
});

/** Waits for the work a request started: it can be accepted and fail. */
const worked = Effect.fn("worked")(function* <E, R>(request: Effect.Effect<Sent, E, R>) {
  const sent = yield* request;
  const refusal = yield* refusalOf(sent);
  if (refusal !== null) return refusal;
  const { operationId } = yield* as(Accepted)(sent.json);
  return isOperationId(operationId) ? yield* outcomeOf(operationId) : "allow";
});

/** A server that does not start says why in words, not with a code. */
const ran = Effect.fn("ran")(function* (context: Context) {
  yield* later;
  const unit = yield* unitOf(context.node, context.writer.id);
  return unit.observedState === "running" ? "allow" : "stopped";
});

/** Today's ways to use a volume. Those of one `use` go through different code. */
const ENTRIES = {
  start: { use: "start", servers: "stopped" },
  restart: { use: "start", servers: "running" },
  startAfterCrash: { use: "start", servers: "running" },
  backUp: { use: "backUp", servers: "running" },
  export: { use: "backUp", servers: "running" },
  scheduledBackup: { use: "backUp", servers: "running" },
  restore: { use: "restoreInto", servers: "running" },
  listFiles: { use: "readFiles", servers: "running" },
  readFile: { use: "readFiles", servers: "running" },
  makeDirectory: { use: "changeFiles", servers: "running" },
  writeFile: { use: "changeFiles", servers: "running" },
  upload: { use: "changeFiles", servers: "running" },
  compress: { use: "changeFiles", servers: "running" },
  deleteFile: { use: "changeFiles", servers: "running" },
  update: { use: "runRecipe", servers: "stopped" },
  reinstall: { use: "runRecipe", servers: "stopped" },
  createServer: { use: "attach", servers: "stopped" },
  attachToStopped: { use: "attach", servers: "stopped" },
  attachToRunning: { use: "attach", servers: "stopped" },
  acceptFiles: { use: "acceptFiles", servers: "running" },
  delete: { use: "delete", servers: "gone" },
  sweepDeleted: { use: "removeFiles", servers: "gone" },
} satisfies Record<string, { readonly use: VolumeUse.Use; readonly servers: Servers }>;
type Entry = keyof typeof ENTRIES;

const attempt = Effect.fn("attempt")(function* (entry: Entry, context: Context) {
  const { node, post, volume, writer } = context;
  const { cookie, send } = node;
  const unit = `/v1/units/${writer.id}`;
  const attach = Effect.fn("attach")(function* (to: Ids.UnitId) {
    const { revision } = yield* unitOf(node, to);
    const mounts = [{ volumeId: volume, target: "/srv" }];
    const json = { revision, mounts };
    return yield* worked(send(`/v1/units/${to}`, { method: "PATCH", cookie, json }));
  });
  switch (entry) {
    case "start":
    case "restart": {
      const refusal = yield* Effect.flatMap(post(`${unit}/actions/${entry}`), refusalOf);
      return refusal ?? (yield* ran(context));
    }
    case "startAfterCrash": {
      const before = yield* unitOf(node, writer.id);
      if (before.observedState === "running") {
        const container = yield* TestLifecycle.containerOf(writer.id);
        yield* TestLifecycle.exits(container, { exitCode: 1 });
      } else {
        yield* TestStore.write(
          WriteSql.use((sql) =>
            Effect.orDie(sql`UPDATE unit SET wanted_state = 'running' WHERE id = ${writer.id}`),
          ),
        );
      }
      return yield* ran(context);
    }
    case "backUp":
      return yield* worked(post(`/v1/volumes/${volume}/backups`));
    case "export":
      return yield* worked(post(`/v1/volumes/${volume}/backups?kind=export`));
    case "scheduledBackup": {
      const backups = yield* Backups;
      return yield* backups.scheduled(volume).pipe(
        Effect.flatMap(outcomeOf),
        Effect.catchTags({
          OperationBusy: () => Effect.succeed("busy"),
          NotFound: () => Effect.succeed("not_found"),
          Conflict: ({ code }) => Effect.succeed(code),
        }),
      );
    }
    case "restore": {
      const json = { keepStopped: true, volumeId: volume };
      return yield* worked(post(`/v1/backups/${context.backup}/restore`, json));
    }
    case "listFiles":
      return yield* said(send(`${unit}/files?path=/data`, { cookie }));
    case "readFile":
      return yield* said(send(`${unit}/files/content?path=${LEVEL}`, { cookie }));
    case "makeDirectory":
      return yield* said(post(`${unit}/files/mkdir`, { path: "/data/new" }));
    case "writeFile": {
      const path = `${unit}/files/content?path=/data/new.txt&createOnly=true`;
      return yield* said(send(path, { method: "PUT", cookie, bytes: new Uint8Array() }));
    }
    case "upload": {
      const json = { path: "/data/up.bin", totalBytes: 0, ifMatch: null };
      const begun = yield* post(`${unit}/uploads`, json);
      const refusal = yield* refusalOf(begun);
      if (refusal !== null) return refusal;
      const { id } = yield* as(Schema.Struct({ id: Schema.String }))(begun.json);
      return yield* worked(post(`/v1/uploads/${id}/complete`));
    }
    case "compress": {
      const json = { sources: [LEVEL], archive: "/data/a.zip", replace: false };
      return yield* worked(post(`${unit}/files/compress`, json));
    }
    case "deleteFile":
      return yield* worked(post(`${unit}/files/delete`, { path: LEVEL }));
    case "update":
    case "reinstall":
      return yield* worked(post(`${unit}/actions/${entry}`));
    case "createServer": {
      const mounts = [{ volumeId: volume, target: "/srv" }];
      const json = { ...APP, name: "new", mounts, start: false };
      return yield* worked(post(`/v1/projects/${node.project.id}/units`, json));
    }
    case "attachToStopped":
      return yield* attach(context.idle.id);
    case "attachToRunning":
      return yield* attach(context.other.id);
    case "acceptFiles": {
      const read = yield* send(`/v1/volumes/${volume}`, { cookie });
      const refusal = yield* refusalOf(read);
      if (refusal !== null) return refusal;
      const { revision } = (yield* as(Runtime.VolumeSnapshot)(read.json)).volume;
      return yield* said(post(`/v1/volumes/${volume}/accept-files`, { revision }));
    }
    case "delete": {
      const path = `/v1/volumes/${volume}?deleteBackups=true`;
      return yield* said(send(path, { method: "DELETE", cookie }));
    }
    case "sweepDeleted": {
      yield* context.host.failRemovals(context.directory, undefined);
      yield* (yield* Volumes).finishDeletes;
      const kept = yield* select`
        SELECT id FROM volume_allocation WHERE volume_id = ${volume} AND released_at IS NULL
      `;
      return kept.length === 0 ? "allow" : "volume_in_use";
    }
  }
});

type Tag = VolumeUse.Condition["_tag"];
type Exceptions = { readonly [E in Entry]?: string };

/** Ways in that answer otherwise than the table does for their use. */
const LATE_BY_WORKER: Exceptions = { compress: "fails", deleteFile: "fails" };
/** These look for the file before they ask for the lock. */
const LOOKS_FIRST: Exceptions = { upload: "fails", compress: "fails", deleteFile: "fails" };
const UNPREPARED: Exceptions = { scheduledBackup: "volume_incomplete" };
/** A change of mounts is only saved. A new server prepares its volumes at once. */
const PREPARES: Exceptions = { createServer: "fails" };

const SCENARIOS = {
  ready: { conditions: ["Ready"], but: {} },
  unprepared: { conditions: ["Preparing"], but: UNPREPARED },
  backingUp: { conditions: ["Busy"], but: {} },
  restoring: { conditions: ["Busy"], but: {} },
  halfRestored: { conditions: ["HalfRestored"], but: {} },
  missing: { conditions: ["DirectoryMissing"], but: PREPARES },
  unchecked: { conditions: ["Unchecked"], but: { ...LATE_BY_WORKER, ...PREPARES } },
  deleting: { conditions: ["Deleting"], but: {} },
  restoringUnprepared: { conditions: ["Busy", "Preparing"], but: UNPREPARED },
  halfRestoredWaits: { conditions: ["Busy", "HalfRestored"], but: {} },
  backingUpMissing: { conditions: ["Busy", "DirectoryMissing"], but: LOOKS_FIRST },
  backingUpUnchecked: { conditions: ["Busy", "Unchecked"], but: {} },
  halfRestoredMissing: { conditions: ["HalfRestored", "DirectoryMissing"], but: {} },
  halfRestoredUnchecked: { conditions: ["HalfRestored", "Unchecked"], but: LATE_BY_WORKER },
} satisfies Record<string, { readonly conditions: ReadonlyArray<Tag>; readonly but: Exceptions }>;
type Scenario = keyof typeof SCENARIOS;

const arrange = Effect.fn("arrange")(function* (scenario: Scenario, context: Context) {
  const { control, host, runner, node, post, volume } = context;
  const engine = yield* Engine;
  const json = { keepStopped: true, volumeId: volume };
  const restore = post(`/v1/backups/${context.backup}/restore`, json);
  const held = Effect.fn("held")(function* (step: string, request: typeof restore) {
    const { reached } = yield* control.pauseNext(step);
    const sent = yield* request;
    assert.strictEqual(sent.status, 202);
    yield* Deferred.await(reached);
  });
  const backingUp = held("create container", post(`/v1/volumes/${volume}/backups`));
  const interrupted = Effect.gen(function* () {
    yield* Ref.set(context.diskFull, true);
    const sent = yield* restore;
    const { operationId } = yield* decodeAccepted(sent.json);
    const end = yield* runner.awaitOperation(operationId);
    assert.strictEqual(end.state, "needs_attention");
    yield* Ref.set(context.diskFull, false);
    return operationId;
  });
  const halfRestored = Effect.gen(function* () {
    const operation = yield* interrupted;
    yield* runner.recover(node.admin, operation, "abandon");
    yield* later;
  });
  const missing = Effect.gen(function* () {
    const [found] = yield* engine.listVolumes({ [Label.volume]: volume });
    const { name } = yield* Effect.fromNullishOr(found);
    yield* control.plantForeignVolume(name, {});
    yield* host.removeTree(context.directory);
  });
  const unchecked = control.failNext("inspect volume", 100_000, "server");
  switch (scenario) {
    case "ready":
    case "unprepared":
      return;
    case "backingUp":
      return yield* backingUp;
    case "restoring":
      return yield* held("create container", restore);
    case "restoringUnprepared":
      return yield* held("create volume", restore);
    case "halfRestored":
      return yield* halfRestored;
    case "halfRestoredWaits":
      return yield* Effect.asVoid(interrupted);
    case "missing":
      return yield* missing;
    case "unchecked":
      return yield* unchecked;
    case "backingUpMissing":
      return yield* Effect.andThen(backingUp, missing);
    case "backingUpUnchecked":
      return yield* Effect.andThen(backingUp, unchecked);
    case "halfRestoredMissing":
      return yield* Effect.andThen(halfRestored, missing);
    case "halfRestoredUnchecked":
      return yield* Effect.andThen(halfRestored, unchecked);
    case "deleting": {
      yield* host.failRemovals(context.directory, "EIO");
      const path = `/v1/volumes/${volume}?deleteBackups=true`;
      const sent = yield* node.send(path, { method: "DELETE", cookie: node.cookie });
      assert.isBelow(sent.status, 300);
    }
  }
});

/** What the store and the engine say about the volume now. */
const conditionsNow = Effect.fn("conditionsNow")(function* (volume: Ids.VolumeId) {
  const readDb = yield* ReadDb;
  const [stored] = yield* readDb.read(VolumeUse.stored({ volume }));
  const engine = yield* Engine;
  const { lost, unread } = yield* findLost(engine, readDb);
  const among = (rows: typeof lost) => rows.some(({ id }) => id === volume);
  const directory = among(lost) ? "missing" : among(unread) ? "unknown" : "own";
  const facts = yield* Effect.fromNullishOr(stored);
  return VolumeUse.conditionsOf(facts, directory, null);
});

const isFresh = (scenario: Scenario) => SCENARIOS[scenario].conditions.some(isPreparing);
const isPreparing = (tag: Tag) => tag === "Preparing";

/** Boots a node, brings its volume into `scenario` and runs `test` there. */
const inScenario = Effect.fn("inScenario")(function* <A, E, R>(
  scenario: Scenario,
  servers: Servers,
  test: (context: Context) => Effect.Effect<A, E, R>,
) {
  const diskFull = yield* Ref.make(false);
  return yield* booted(
    Effect.gen(function* () {
      const context = yield* arranged(servers, isFresh(scenario), diskFull);
      yield* arrange(scenario, context);
      return yield* test(context);
    }),
    {
      onHelper: Effect.fn("onHelper")(function* (resolved) {
        const { job } = yield* TestWorker.jobOf(resolved);
        if (job !== "restore" || !(yield* Ref.get(diskFull))) return Option.none();
        const logs = yield* TestWorker.resultLine({ status: "disk_full", mutated: true });
        return Option.some({ exitCode: 23, logs });
      }),
    },
  );
});

/** Tries `entries` one after the other and compares what each said with the table. */
const compared = Effect.fn("compared")(function* (
  scenario: Scenario,
  entries: ReadonlyArray<Entry>,
  context: Context,
) {
  const conditions = yield* conditionsNow(context.volume);
  const tags: ReadonlyArray<Tag> = SCENARIOS[scenario].conditions;
  assert.deepStrictEqual(
    Arr.map(conditions, ({ _tag }) => _tag),
    tags,
  );
  const found = yield* Effect.forEach(
    entries,
    (entry) => Effect.map(attempt(entry, context), (answer) => [entry, answer] as const),
    { concurrency: 1 },
  );
  const wanted = Arr.map(found, ([entry, answer]) => {
    const checked = VolumeUse.check(ENTRIES[entry].use, conditions);
    const but: Exceptions = SCENARIOS[scenario].but;
    const expected = but[entry] ?? (checked.allowed ? "allow" : checked.code);
    // A server that did not start gave no code: any refusal is right.
    return [entry, answer === "stopped" && expected !== "allow" ? answer : expected] as const;
  });
  assert.deepStrictEqual(Record.fromEntries(found), Record.fromEntries(wanted));
});

const OPERATION = Ids.OperationId.make("op_111111");
const BACKUP = Ids.BackupId.make("bak_111111");
const EXAMPLES: Record<Tag, VolumeUse.Condition> = {
  Deleting: VolumeUse.Condition.Deleting(),
  Busy: VolumeUse.Condition.Busy({ operation: OPERATION, kind: "volume.backup", running: true }),
  Preparing: VolumeUse.Condition.Preparing(),
  HalfRestored: VolumeUse.Condition.HalfRestored({ operation: OPERATION, safety: BACKUP }),
  DirectoryMissing: VolumeUse.Condition.DirectoryMissing(),
  Unchecked: VolumeUse.Condition.Unchecked(),
  Ready: VolumeUse.Condition.Ready(),
};

/** A refused request changes nothing, so one node answers all of them. Any other gets its own. */
const isRefused = (scenario: Scenario, entry: Entry) => {
  const { use } = ENTRIES[entry];
  if (entry === "startAfterCrash") return false;
  if (use === "readFiles") return true;
  return SCENARIOS[scenario].conditions.some((tag: Tag) => {
    const checked = VolumeUse.check(use, [EXAMPLES[tag]]);
    return !checked.allowed && checked.code !== "fails";
  });
};

/** A volume that is being deleted has no servers, so only what names the volume itself can ask. */
const NAMES_VOLUME: ReadonlyArray<Entry> = [
  ...(["backUp", "export", "scheduledBackup", "restore", "createServer"] as const),
  ...(["attachToStopped", "attachToRunning", "acceptFiles", "delete", "sweepDeleted"] as const),
];
const isAsked = (scenario: Scenario, entry: Entry) =>
  scenario !== "deleting" || NAMES_VOLUME.includes(entry);

const serversOf = (scenario: Scenario, entry: Entry): Servers =>
  scenario === "deleting" ? "gone" : ENTRIES[entry].servers;

const CELLS = Arr.flatMap(Record.keys(SCENARIOS), (scenario) => {
  const asked = Arr.filter(Record.keys(ENTRIES), (entry) => isAsked(scenario, entry));
  const nodes = Arr.groupBy(asked, (entry): string =>
    isRefused(scenario, entry) ? serversOf(scenario, entry) : entry,
  );
  return Arr.map(
    Record.values(nodes),
    (entries) => [scenario, Arr.join(entries, ", "), entries] as const,
  );
});

layer(TestStore.platform, { buildPerTest: true })(
  "labs/node/What a volume may be used for",
  (it) => {
    it.effect.each(CELLS)("%s: %s", ([scenario, , entries]) =>
      inScenario(scenario, serversOf(scenario, entries[0]), (context) =>
        compared(scenario, entries, context),
      ),
    );

    it.effect("knows who holds a volume and which backup undoes a stopped restore", () =>
      inScenario("halfRestoredWaits", "running", ({ volume, writer, other }) =>
        Effect.gen(function* () {
          const readDb = yield* ReadDb;
          const [stored, ...more] = yield* readDb.read(VolumeUse.stored({ volume }));
          const facts = yield* Effect.fromNullishOr(stored);
          assert.deepStrictEqual(more, []);
          const mounted = yield* readDb.read(VolumeUse.stored({ unit: writer.id }));
          assert.deepStrictEqual(mounted, [facts]);
          const unrelated = yield* readDb.read(VolumeUse.stored({ unit: other.id }));
          assert.deepStrictEqual(unrelated, []);

          const holder = yield* Effect.fromNullishOr(facts.holder);
          const [row] = yield* select`SELECT interrupted_write ->> '$.operation', restore_safety_id
          FROM volume WHERE id = ${volume}`;
          assert.isNotNull(facts.mark?.safety);
          assert.deepStrictEqual([facts.mark?.operation, facts.mark?.safety], row);
          const { operation } = holder;
          assert.deepStrictEqual(holder, { operation, kind: "volume.restore", running: false });
          assert.strictEqual(operation, facts.mark?.operation);

          const mark = yield* Effect.fromNullishOr(facts.mark);
          const halfRestored = VolumeUse.Condition.HalfRestored(mark);
          assert.deepStrictEqual(VolumeUse.conditionsOf(facts, "own", OPERATION), [
            VolumeUse.Condition.Busy(holder),
            halfRestored,
          ]);
          assert.deepStrictEqual(VolumeUse.conditionsOf(facts, "own", operation), [halfRestored]);
          const released = { ...facts, holder: null, mark: null, preparation: null };
          assert.deepStrictEqual(VolumeUse.conditionsOf(released, "own", null), [
            EXAMPLES.Preparing,
          ]);
        }),
      ),
    );

    it.effect("says that a running operation is running", () =>
      inScenario("backingUp", "stopped", ({ volume }) =>
        Effect.gen(function* () {
          const [stored] = yield* (yield* ReadDb).read(VolumeUse.stored({ volume }));
          const { holder } = yield* Effect.fromNullishOr(stored);
          assert.strictEqual(holder?.kind, "volume.backup");
          assert.isTrue(holder?.running);
        }),
      ),
    );

    it("finds a volume that is being deleted for nobody, not even its own servers", () => {
      const uses: ReadonlyArray<VolumeUse.Use> = ["start", "readFiles", "changeFiles", "runRecipe"];
      for (const use of uses) {
        assert.deepStrictEqual(VolumeUse.check(use, [EXAMPLES.Deleting]), {
          allowed: false,
          code: "not_found",
          condition: EXAMPLES.Deleting,
        });
      }
    });
  },
);
