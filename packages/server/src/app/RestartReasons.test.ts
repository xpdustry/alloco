/**
 * What `pendingRestart` claims: a live resize needs no restart (only an advisory), a refused one
 * says so, and fingerprints an earlier alloco stored keep their meaning after an upgrade.
 */
import { Catalog, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql";

import * as TestAccess from "#access/TestAccess.ts";
import { as } from "#api/TestHttp.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { convertLegacyFingerprints } from "./LegacyConversion.ts";
import * as TestLegacy from "./TestLegacyFingerprint.ts";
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
} from "./TestNode.ts";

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

/** `/tmp`'s options and `/dev/shm`'s size, as Docker was last asked to make a container. */
const madeSizes = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  const made = yield* control.created;
  const servers = Arr.filter(made, (each) => each.body.Labels["alloco.kind"] === "server");
  const host = (yield* Effect.fromOption(Arr.last(servers))).body.HostConfig;
  return { tmp: host.Tmpfs["/tmp"], shm: host.ShmSize };
});

const write = <E>(effect: Effect.Effect<unknown, E, SqlClient.SqlClient>) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(Effect.as(effect, { result: undefined })),
  );

const legacyNow = (unit: Ids.UnitId) =>
  Effect.flatMap(ReadDb, (readDb) => readDb.read(TestLegacy.of(unit)));

const storeApplied = (unit: Ids.UnitId, applied: string) =>
  write(
    SqlClient.SqlClient.use(
      (sql) => sql`UPDATE unit SET applied_config = ${applied} WHERE id = ${unit}`,
    ),
  );

/** Leaves the running container recorded as an earlier alloco would have. */
const asLegacy = Effect.fn("asLegacy")(function* (unit: Ids.UnitId) {
  const applied = yield* legacyNow(unit);
  yield* storeApplied(unit, applied);
  return applied;
});

const upgradeBoot = convertLegacyFingerprints;

const addVariable = Effect.fn("addVariable")(function* (node: Node, unit: Ids.UnitId, key: string) {
  const sent = yield* node.send(`/v1/units/${unit}/variables`, {
    method: "POST",
    cookie: node.cookie,
    json: { edits: [{ op: "set", key, kind: "value", value: "on", revision: null }] },
  });
  assert.strictEqual(sent.status, 200);
});

const unreachable = TestOps.scriptedWorkers(() => Effect.die("no helper runs")).pipe(
  Layer.tap((context) => Context.get(context, FakeEngine.FakeEngineControl).disconnect),
);

layer(TestStore.platform, { buildPerTest: true })("app/Restart reasons", (it) => {
  it.effect("takes a memory resize live, noting only the sizes a restart will change", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* running(node);
        const first = yield* madeSizes;
        assert.strictEqual(first.shm, 256 * MiB);
        assert.include(first.tmp, `size=${256 * MiB}`);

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
        assert.include(second.tmp, `size=${512 * MiB}`);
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
        yield* write(
          SqlClient.SqlClient.use((sql) =>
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

  it.effect(
    "asks no restart of an unchanged server after an upgrade, and still of a changed one",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* running(node);
          const applied = yield* asLegacy(unit.id);
          const read = yield* claimsOf(node, unit.id);
          assert.deepStrictEqual(read, IN_SYNC);

          // Not yet converted: only the specs can name what changed.
          yield* addVariable(node, unit.id, "FIRST");
          const unnamed = yield* claimsOf(node, unit.id);
          assert.deepStrictEqual(unnamed, pending("process"));
          yield* upgradeBoot;
          const [kept] = yield* TestAccess.select`
          SELECT applied_config FROM unit WHERE id = ${unit.id}
        `;
          assert.strictEqual(kept?.[0], applied, "a changed server keeps its record");

          yield* powered(node, unit.id, "restart");
          const restarted = yield* claimsOf(node, unit.id);
          assert.deepStrictEqual(restarted, IN_SYNC);

          // Converted at boot, a later change is named.
          yield* asLegacy(unit.id);
          yield* upgradeBoot;
          const converted = yield* claimsOf(node, unit.id);
          assert.deepStrictEqual(converted, IN_SYNC);
          yield* addVariable(node, unit.id, "SECOND");
          const named = yield* claimsOf(node, unit.id);
          assert.deepStrictEqual(named, pending("variables"));
        }),
      ),
  );

  it.effect("names the image or process an unconverted legacy record differs in", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* published(NEXT);
        const unit = yield* running(node);
        yield* asLegacy(unit.id);
        const process = { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve", "--next"] };
        const changed = yield* edited(node, unit.id, { process });
        assert.deepStrictEqual(claims(changed), pending("process"));
        const moved = yield* edited(node, unit.id, {
          process: { ...process, image: NEXT, cmd: ["serve"] },
        });
        assert.deepStrictEqual(claims(moved), pending("image"));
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

  it.effect("clears the restart an earlier alloco asked for a live resize", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* running(node);
        const [hash] = (yield* legacyNow(unit.id)).split(" ");
        yield* edited(node, unit.id, { limits: limits(2048) });
        // As that alloco left it: hashed with the memory it started with, its limits updated.
        const [, now, written] = (yield* legacyNow(unit.id)).split(" ");
        yield* storeApplied(unit.id, `${hash} ${now} ${written}`);
        yield* upgradeBoot;
        const converted = yield* claimsOf(node, unit.id);
        assert.deepStrictEqual(converted, stale(256, 512));
      }),
    ),
  );

  it.effect("recognises a server started at a size no guess reaches, resized live since", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* running(node, { limits: limits(1500) });
        const [hash] = (yield* legacyNow(unit.id)).split(" ");
        yield* edited(node, unit.id, { limits: limits(2048) });
        const [, now, written] = (yield* legacyNow(unit.id)).split(" ");
        yield* storeApplied(unit.id, `${hash} ${now} ${written}`);
        yield* upgradeBoot;
        const converted = yield* claimsOf(node, unit.id);
        assert.deepStrictEqual(converted, stale(375, 512));
      }),
    ),
  );

  it.effect("still names a change made to a live-resized server before the upgrade", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* running(node, { limits: limits(1500) });
        const [hash] = (yield* legacyNow(unit.id)).split(" ");
        yield* edited(node, unit.id, { limits: limits(2048) });
        yield* addVariable(node, unit.id, "LATER");
        const [, now, written] = (yield* legacyNow(unit.id)).split(" ");
        yield* storeApplied(unit.id, `${hash} ${now} ${written}`);
        yield* upgradeBoot;
        const claimed = yield* claimsOf(node, unit.id);
        assert.deepStrictEqual(claimed, pending("process"));
      }),
    ),
  );

  it.effect("resizes a legacy server live, and keeps a resize it was refused", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* running(node);
        yield* asLegacy(unit.id);
        const raised = yield* edited(node, unit.id, { limits: limits(2048) });
        assert.deepStrictEqual(claims(raised), stale(256, 512));

        yield* powered(node, unit.id, "restart");
        yield* asLegacy(unit.id);
        yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`
              UPDATE unit SET limits_json = json_set(limits_json, '$.memoryMiB', 4096)
              WHERE id = ${unit.id}
            `,
          ),
        );
        const refused = yield* claimsOf(node, unit.id);
        assert.deepStrictEqual(refused, pending("limits_live_failed"));
        yield* upgradeBoot;
        const converted = yield* claimsOf(node, unit.id);
        assert.deepStrictEqual(converted, pending("limits_live_failed"));
      }),
    ),
  );

  it.effect("boots with the engine away, converting what the likely sizes reproduce", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const [plain, resized] = yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const web = yield* running(node);
          const odd = yield* running(node, { name: "odd", limits: limits(1500) });
          const [hash] = (yield* legacyNow(odd.id)).split(" ");
          yield* edited(node, odd.id, { limits: limits(2048) });
          const [, now, written] = (yield* legacyNow(odd.id)).split(" ");
          yield* storeApplied(odd.id, `${hash} ${now} ${written}`);
          yield* asLegacy(web.id);
          return [web.id, odd.id] as const;
        }),
        { directory },
      );
      yield* booted(
        Effect.gen(function* () {
          const [web, odd] = yield* TestAccess.select`
            SELECT applied_config FROM unit WHERE id IN (${plain}, ${resized}) ORDER BY id = ${plain} DESC
          `;
          assert.match(String(web?.[0]), /^\{/u, "a size the likely ones reproduce converts");
          assert.isFalse(String(odd?.[0]).startsWith("{"), "one they cannot stays as recorded");
        }),
        { directory, engine: unreachable },
      );
    }),
  );

  it.effect("converts legacy records as the node boots", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const unit = yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const web = yield* running(node);
          yield* asLegacy(web.id);
          return web.id;
        }),
        { directory },
      );
      yield* booted(
        Effect.gen(function* () {
          const [row] = yield* TestAccess.select`
            SELECT applied_config FROM unit WHERE id = ${unit}
          `;
          assert.match(String(row?.[0]), /^\{/u);
        }),
        // This node's engine is its own, without the container: away, it forgets nothing.
        { directory, engine: unreachable },
      );
    }),
  );
});
