import { Backups, Catalog, type Ids, Runtime } from "@alloco/contract";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { isPrepared } from "@alloco/runtime/engine/VolumePresence.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, jsonText } from "@alloco/server/api/TestHttp.ts";
import * as StepRegistry from "@alloco/server/app/StepRegistry.ts";
import { BackupScheduler } from "@alloco/server/backups/BackupScheduler.ts";
import { BackupSteps } from "@alloco/server/backups/BackupSteps.ts";
import { STEPS as BACKUP_STEPS } from "@alloco/server/backups/BackupStepStates.ts";
import { CaddyContainer } from "@alloco/server/domains/CaddyContainer.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { RECIPE_STEPS } from "@alloco/server/recipes/RecipeSteps.ts";
import * as FileSteps from "@alloco/server/storage/files/WorkerSteps.ts";
import * as VolumeProvisioner from "@alloco/server/storage/VolumeProvisioner.ts";
import * as VolumeRows from "@alloco/server/storage/VolumeRows.ts";
import { CommitCoordinator } from "@alloco/server/store/Commit.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import { EnginePhase } from "@alloco/server/units/EnginePhase.ts";
import { UNIT_STEPS } from "@alloco/server/units/UnitSteps.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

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
} from "#TestNode.ts";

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

layer(TestStore.platform, { buildPerTest: true })("app assembly", (it) => {
  it.effect("registers every step tag each zone declares, each once", () =>
    booted(
      Effect.gen(function* () {
        const registry = yield* StepRegistry.registry;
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
        assert.isFalse(isPrepared(before.allocation?.preparation ?? {}));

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
        assert.isTrue(isPrepared(after.allocation?.preparation ?? {}));
        // The image does not have /srv/site, so there is nothing to seed.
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
          WriteSql.use((sql) =>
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
          readDb.read(ReadSql.use((sql) => sql`SELECT id FROM operation`.values)),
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
        const phase = yield* EnginePhase;
        yield* phase.tell("answered");
        const recovering = yield* scheduler.tickOnce;
        assert.deepStrictEqual(recovering, [], "held while the engine recovers");
        yield* phase.tell("recovered");
        // This pass or the node's own, which an operation's change wakes too, submits the first.
        yield* scheduler.tickOnce;
        const notYet = yield* scheduler.tickOnce;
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
        yield* TestClock.adjust("10 minutes");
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
        // The image arrived after boot, and no retry has run since.
        const before = yield* caddyContainer.status;
        assert.strictEqual(before.state, "missing");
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
