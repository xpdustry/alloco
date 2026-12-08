import * as NodeHttp from "node:http";

import { Backups, Catalog, type Ids, Runtime } from "@alloco/contract";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, it as plain, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { as, jsonText } from "#api/TestHttp.ts";
import * as Engine from "#engine/Engine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import * as Caddy from "#gateway/Caddy.ts";
import { CaddyContainer } from "#gateway/CaddyContainer.ts";
import { QuotaGuard } from "#host/QuotaGuard.ts";
import { BackupScheduler } from "#lifecycle/BackupScheduler.ts";
import { BackupSteps, STEPS as BACKUP_STEPS } from "#lifecycle/BackupSteps.ts";
import { RECIPE_STEPS } from "#lifecycle/RecipeSteps.ts";
import { UNIT_STEPS } from "#lifecycle/UnitSteps.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as FileSteps from "#storage/files/WorkerSteps.ts";
import * as VolumeProvisioner from "#storage/VolumeProvisioner.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import * as AppSteps from "./Steps.ts";
import {
  booted,
  created,
  done,
  game,
  IMAGE,
  isOperationId,
  isSecretVersionId,
  setUp,
  unitNamed,
} from "./TestNode.ts";

/** The step tags of `unit`'s latest operation of `kind`, in order. */
const stepsOf = (unit: Ids.UnitId, kind: string) =>
  Effect.map(
    TestAccess.select`
      SELECT s.tag FROM operation_step s JOIN operation o ON o.id = s.operation_id
      WHERE o.id = (
        SELECT id FROM operation
        WHERE kind = ${kind} AND scope = ${`unit:${unit}`}
        ORDER BY created_at DESC LIMIT 1
      )
      ORDER BY s.idx
    `,
    Arr.map(([tag]) => String(tag)),
  );

/** A unix-socket HTTP server answering `{}` to everything, recording each path it is asked. */
const recordingSocket = Effect.fn("recordingSocket")(function* (directory: string, name: string) {
  const socketPath = `${directory}/${name}.sock`;
  const seen: Array<string> = [];
  const server = NodeHttp.createServer((request, response) => {
    seen.push(request.url ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(socketPath, () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );
  return { socketPath, seen };
});

plain.effect("gives the engine and Caddy each their own socket within one layer graph", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-boot-" });
    const docker = yield* recordingSocket(directory, "docker");
    const admin = yield* recordingSocket(directory, "caddy");
    const built = yield* Layer.build(
      Layer.mergeAll(
        Engine.layer({ installation: "inst1", socketPath: docker.socketPath }),
        Caddy.layer({ socketPath: admin.socketPath }),
      ),
    );
    yield* Effect.exit(Context.get(built, Engine.Engine).ping);
    yield* Effect.exit(Context.get(built, Caddy.Caddy).load(Redacted.make("{}")));
    assert.isNotEmpty(docker.seen);
    assert.isFalse(Arr.some(docker.seen, (path) => path.startsWith("/load")));
    assert.deepStrictEqual(admin.seen, ["/load"]);
  }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
);

layer(TestStore.platform, { buildPerTest: true })("app assembly", (it) => {
  it.effect("registers every step tag each zone declares, each once", () =>
    booted(
      Effect.gen(function* () {
        const registry = yield* AppSteps.registry;
        const provisioner = yield* VolumeProvisioner.VolumeProvisioner;
        const files = yield* FileSteps.steps;
        const backups = yield* BackupSteps;
        const declared = [
          ...Object.keys(provisioner.steps),
          ...Object.keys(files),
          ...Object.keys(backups.steps),
          ...Object.values(BACKUP_STEPS),
          ...Object.values(RECIPE_STEPS),
          ...Object.values(UNIT_STEPS),
        ];
        const registered = new Set(Object.keys(registry.steps));
        assert.deepStrictEqual(
          Arr.filter(declared, (tag) => !registered.has(tag)),
          [],
        );
        assert.isDefined(registry.resumeWriters);
      }),
    ),
  );

  it.effect("prepares a volume made over /v1 when a create starts a unit on it", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const made = yield* node.send(`/v1/projects/${node.project.id}/volumes`, {
          method: "POST",
          cookie: node.cookie,
          json: { name: "site", capBytes: 64 * 1024 * 1024, ownerUid: 1000, ownerGid: 1000 },
        });
        assert.strictEqual(made.status, 201);
        const site = yield* as(Runtime.Volume)(made.json);
        const readDb = yield* ReadDb;
        const before = yield* readDb.read(VolumeRows.fetchVolume(site.id));
        assert.isFalse(VolumeProvisioner.isPrepared(before.allocation?.preparation ?? {}));

        const web = yield* created(node, {
          name: "web",
          kind: "app",
          process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
          mounts: [{ volumeId: site.id, target: "/srv/site" }],
          start: true,
        });
        // `created` waits for the operation to end `done`: only if the start found it prepared.
        const steps = yield* stepsOf(web.id, "unit.create");
        assert.deepStrictEqual(steps, [
          UNIT_STEPS.process,
          VolumeProvisioner.PREPARATION_STEPS.allocate,
          VolumeProvisioner.PREPARATION_STEPS.seed,
          VolumeProvisioner.PREPARATION_STEPS.handOver,
          VolumeProvisioner.PREPARATION_STEPS.permissions,
          UNIT_STEPS.restart,
        ]);
        const after = yield* readDb.read(VolumeRows.fetchVolume(site.id));
        assert.isTrue(VolumeProvisioner.isPrepared(after.allocation?.preparation ?? {}));
        // The image holds nothing at /srv/site: nothing to seed, as Docker would find.
        assert.strictEqual(after.allocation?.preparation.seed, "skipped");

        // Node › Health probed the seccomp guard in the contained worker.
        const health = yield* node
          .send("/v1/node/health/recheck", { method: "POST", cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Catalog.NodeHealthReport)(sent.json)));
        const byId = (id: string) => health.checks.find((check) => check.id === id);
        assert.isUndefined(byId("worker-go"));
        assert.include(byId("seccomp")?.found ?? "", "seccomp guard probe passed");

        // A probe that cannot run says so, and keeps hard quotas as the last answer left them.
        yield* (yield* FakeEngineControl).failNext("create container", 1, "server");
        const unanswered = yield* node
          .send("/v1/node/health/recheck", { method: "POST", cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Catalog.NodeHealthReport)(sent.json)));
        const rechecked = (id: string) => unanswered.checks.find((check) => check.id === id);
        assert.strictEqual(rechecked("seccomp")?.status, "degraded");
        assert.include(rechecked("seccomp")?.found ?? "", "did not answer");
        assert.include(rechecked("seccomp")?.found ?? "", "kept the last verdict: hard quotas on");
        assert.strictEqual(rechecked("project-quotas")?.status, "pass");
        const kept = yield* (yield* QuotaGuard).hardQuotasAllowed;
        assert.isTrue(kept);
      }),
    ),
  );

  it.effect("creates, installs and starts a game through the assembled router", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const sent = yield* node.send(`/v1/projects/${node.project.id}/units`, {
          method: "POST",
          cookie: node.cookie,
          json: game(node),
        });
        const answered = yield* jsonText(sent.json);
        assert.strictEqual(sent.status, 201, answered);
        assert.notInclude(answered, "hunter2");
        const change = yield* as(Catalog.UnitChange)(sent.json);
        yield* Effect.flatMap(Effect.fromNullishOr(change.operationId), done);
        const steps = yield* stepsOf(change.unit.id, "unit.create");
        assert.deepStrictEqual(
          Arr.filter(steps, (tag) => !tag.startsWith("storage.")),
          [
            UNIT_STEPS.process,
            RECIPE_STEPS.stopWriters,
            RECIPE_STEPS.step,
            RECIPE_STEPS.restartWriters,
            UNIT_STEPS.restart,
          ],
        );
        const variables = yield* node
          .send(`/v1/units/${change.unit.id}/variables`, { cookie: node.cookie })
          .pipe(Effect.flatMap((read) => jsonText(read.json)));
        assert.include(variables, "RCON_PASSWORD");
        const stored =
          yield* TestAccess.select`SELECT input_json FROM operation UNION ALL SELECT checkpoint_json FROM operation_step`;
        const kept = yield* jsonText(stored);
        assert.notInclude(kept, "hunter2");
        const sealed = yield* TestAccess.select`SELECT secret_version_id FROM variable`;
        assert.isTrue(Arr.some(sealed, ([id]) => isSecretVersionId(id)));

        const unit = yield* unitNamed(node, "paper");
        assert.isTrue(Option.isSome(unit));
        assert.strictEqual(Option.getOrUndefined(unit)?.observedState, "running");
      }),
    ),
  );

  it.effect("schedules a policy's backups once per interval, skipping volumes not due", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const policy = yield* node
          .send(`/v1/orgs/${node.org}/backup-policies`, {
            method: "POST",
            cookie: node.cookie,
            json: {
              name: "hourly",
              tiers: { hourly: 3, daily: 2 },
              destination: { kind: "local" },
            },
          })
          .pipe(Effect.flatMap((sent) => as(Backups.BackupPolicy)(sent.json)));
        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(
              sql`UPDATE volume SET backup_policy_id = ${policy.id} WHERE id = ${node.volume.id}`,
              { result: undefined },
            ),
          ),
        );
        const scheduler = yield* BackupScheduler;
        const operationRunner = yield* OperationRunner;
        const readDb = yield* ReadDb;
        const settled = Effect.flatMap(
          readDb.read(SqlClient.SqlClient.use((sql) => sql`SELECT id FROM operation`.values)),
          (operations) =>
            Effect.forEach(
              Arr.filter(
                Arr.map(operations, ([id]) => id),
                isOperationId,
              ),
              (id) => operationRunner.awaitOperation(id),
              { concurrency: 1, discard: true },
            ),
        );
        const first = yield* scheduler.tickOnce;
        const notYet = yield* scheduler.tickOnce;
        assert.deepStrictEqual(first, [node.volume.id]);
        assert.deepStrictEqual(notYet, []);
        yield* settled;
        // The node's own loop wakes every minute: past the hour it schedules the next one itself.
        yield* TestClock.adjust("61 minutes");
        yield* settled;
        const caughtUp = yield* scheduler.tickOnce;
        assert.deepStrictEqual(caughtUp, []);
        const listed = yield* node
          .send(`/v1/projects/${node.project.id}/backups`, { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Backups.BackupList)(sent.json)));
        assert.deepStrictEqual(
          Arr.map(
            Arr.filter(listed.backups, (backup) => backup.kind === "scheduled"),
            (backup) => backup.state,
          ),
          ["done", "done"],
        );
      }),
    ),
  );

  it.effect("retries gateway container startup after an initial engine failure", () =>
    booted(
      Effect.gen(function* () {
        const control = yield* FakeEngineControl;
        const caddyContainer = yield* CaddyContainer;
        // At boot the gateway image was not present yet, so the initial ensureRunning failed.
        const initial = yield* caddyContainer.status;
        assert.strictEqual(initial.state, "missing");

        yield* control.addImage("alloco/gateway@sha256:9999");
        for (let tick = 0; tick < 20; tick++) {
          yield* TestClock.adjust("30 seconds");
          const current = yield* caddyContainer.status;
          if (current.state === "running") break;
        }
        const recovered = yield* caddyContainer.status;
        assert.strictEqual(recovered.state, "running");
        assert.strictEqual(recovered.image, "alloco/gateway@sha256:9999");
      }),
      { gatewayImage: "alloco/gateway@sha256:9999" },
    ),
  );

  it.effect("starts the gateway again when the node admin asks for a reconcile", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngineControl;
        yield* control.addImage("alloco/gateway@sha256:8888");
        const caddyContainer = yield* CaddyContainer;
        const running = yield* caddyContainer.ensureRunning;
        assert.strictEqual(running.state, "running");
        // Stopped through alloco, nothing brings it back by itself.
        yield* caddyContainer.stop;
        const reconciled = yield* node.send("/v1/node/gateway/reconcile", {
          method: "POST",
          cookie: node.cookie,
        });
        assert.strictEqual(reconciled.status, 200);
        const back = yield* caddyContainer.status;
        assert.strictEqual(back.state, "running");
      }),
      { gatewayImage: "alloco/gateway@sha256:8888" },
    ),
  );
});
