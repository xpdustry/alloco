import { Access, Alerts, Backups, History, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { Authenticator } from "#access/Authenticator.ts";
import { NO_LEVELS } from "#access/PermissionMatrix.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Backups as BackupsService } from "#lifecycle/Backups.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestStore from "#store/TestStore.ts";

import { REQUEST_ID_HEADER } from "./Security.ts";
import {
  answers,
  answersProblem,
  as,
  bodyAs,
  elsewhere,
  inviteBob,
  makeVolume,
  refused,
  seed,
  type Sent,
  signIn,
  withAdmin,
  withApi,
  withSeed,
} from "./TestHttp.ts";

const decodePolicy = as(Backups.BackupPolicy);
const decodeAccepted = as(Backups.OperationAccepted);
/** What a refusal says, and what it names as missing. */
const Told = Schema.Struct({ detail: Schema.String, missing: Schema.Array(Access.MissingRight) });
const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const quiet: TestLifecycle.Helpers = () => Effect.succeed({ exitCode: 0, logs: "" });

/**
 * Accepted, and run to its end before the next call: each locks the server. The fake node has no
 * backup root, so what it makes of the operation is beside the point.
 */
const accepted = Effect.fn("BackupsTest.accepted")(function* <E, R>(
  call: Effect.Effect<Sent, E, R>,
) {
  const sent = yield* call;
  assert.strictEqual(sent.status, 202);
  const { operationId } = yield* decodeAccepted(sent.json);
  const operations = yield* OperationRunner;
  yield* Effect.orDie(operations.awaitOperation(operationId));
  return operationId;
});

layer(TestStore.platform, { buildPerTest: true })("backup routes", (it) => {
  describe("policies", () => {
    it.effect(
      "creates, updates and deletes a policy with a replacement, within its organisation",
      withAdmin(function* ({ send, cookie }, { org }) {
        const base = `/v1/orgs/${org}/backup-policies`;
        const create = (name: string) =>
          send.post(base, cookie, {
            name,
            tiers: { daily: 7 },
            destination: { kind: "local" },
          });
        const made = yield* create("nightly");
        assert.strictEqual(made.status, 201);
        const nightly = yield* decodePolicy(made.json);
        const weekly = yield* create("weekly").pipe(bodyAs(Backups.BackupPolicy));
        yield* refused(create("nightly"), 409);
        yield* refused(
          send.post(base, cookie, {
            name: "remote",
            tiers: {},
            destination: {
              kind: "s3",
              integrationId: `int_${"0".repeat(26)}`,
              bucket: "b",
              region: "eu",
              prefix: "",
              addressing: "path",
            },
          }),
          422,
        );

        const updated = yield* send
          .patch(`/v1/backup-policies/${nightly.id}`, cookie, {
            tiers: { daily: 3, weekly: 2 },
            revision: nightly.revision,
          })
          .pipe(bodyAs(Backups.BackupPolicy));
        assert.deepStrictEqual(updated.tiers, { daily: 3, weekly: 2 });

        yield* answers(
          send.delete(`/v1/backup-policies/${nightly.id}?replacement=${weekly.id}`, cookie),
          204,
        );
        const listed = yield* send.get(base, cookie).pipe(bodyAs(Backups.BackupPolicyList));
        assert.deepStrictEqual(
          Arr.map(listed.policies, (policy) => policy.name),
          ["weekly"],
        );

        yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        yield* answersProblem(
          send.post(base, bob, { name: "mine", tiers: {}, destination: { kind: "local" } }),
          403,
        );
        const other = yield* elsewhere(send, cookie);
        const theirs = yield* send
          .post(`/v1/orgs/${other.org.id}/backup-policies`, cookie, {
            name: "theirs",
            tiers: {},
            destination: { kind: "local" },
          })
          .pipe(bodyAs(Backups.BackupPolicy));
        const hidden = yield* send.patch(`/v1/backup-policies/${theirs.id}`, bob, {
          name: "taken",
          revision: 1,
        });
        yield* answersProblem(Effect.succeed(hidden), 404);
        assert.deepInclude(hidden.json, { id: theirs.id });
      }),
    );

    it.effect(
      "deletes a policy once, and hides it from everyone else",
      withAdmin(function* ({ send, cookie }, { org }) {
        const policy = yield* send
          .post(`/v1/orgs/${org}/backup-policies`, cookie, {
            name: "nightly",
            tiers: {},
            destination: { kind: "local" },
          })
          .pipe(bodyAs(Backups.BackupPolicy));
        const path = `/v1/backup-policies/${policy.id}`;
        yield* answers(send.delete(path, cookie), 204);
        const unkeyed = yield* send.delete(path, cookie);
        yield* answersProblem(Effect.succeed(unkeyed), 404);
        assert.deepInclude(unkeyed.json, { id: policy.id });

        const other = yield* elsewhere(send, cookie);
        yield* inviteBob(send, cookie, Access.orgScope(other.org.id), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        const stranger = yield* send.delete(path, bob);
        yield* answersProblem(Effect.succeed(stranger), 404);
        assert.deepInclude(stranger.json, { id: policy.id });
      }),
    );
  });

  describe("backups", () => {
    it.effect(
      "backs up on demand, lists, reads, restores and deletes a project's backups",
      withApi(
        function* ({ send, logged }, { admin, org }) {
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, volume.id);
          yield* TestLifecycle.mount(first.id, volume.id, "/data");
          // A backup holds its volume's lock while it runs: the manual one gets its own volume.
          const logs = yield* makeVolume(send, cookie, project.id, "logs");
          yield* TestLifecycle.prepare(admin, logs.id);

          const manual = yield* send.post(`/v1/volumes/${logs.id}/backups`, cookie);
          assert.strictEqual(manual.status, 202);
          const { operationId } = yield* decodeAccepted(manual.json);
          // The request's own line names the operation it started, and only that request's,
          // beside the id the caller got back.
          const lines = yield* logged;
          const started = yield* Effect.forEach(
            Arr.filter(lines, (line) => line.includes(operationId)),
            (line) => decodeLine(line),
            { concurrency: 1 },
          );
          assert.deepStrictEqual(started, [
            {
              event: "http.request",
              requestId: manual.headers[REQUEST_ID_HEADER],
              method: "POST",
              path: `/v1/volumes/${logs.id}/backups`,
              status: 202,
              durationMs: 0,
              operationId,
            },
          ]);
          const operation = yield* send
            .get(`/v1/operations/${operationId}`, cookie)
            .pipe(bodyAs(Runtime.OperationSnapshot));
          assert.strictEqual(operation.operation.kind, "volume.backup");

          const kept = yield* TestLifecycle.backedUp(volume.id);
          const spare = yield* TestLifecycle.backedUp(volume.id);
          const listed = yield* send
            .get(`/v1/projects/${project.id}/backups`, cookie)
            .pipe(bodyAs(Backups.BackupList));
          assert.includeMembers(
            Arr.map(listed.backups, (backup) => backup.id),
            [kept, spare],
          );
          const read = yield* send
            .get(`/v1/backups/${kept}`, cookie)
            .pipe(bodyAs(Backups.BackupSnapshot));
          assert.deepInclude(read.backup, { state: "done", kind: "manual", sizeBytes: 10 });

          yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          yield* answers(send.get(`/v1/projects/${project.id}/backups`, bob), 200);
          yield* answersProblem(send.post(`/v1/backups/${kept}/restore`, bob, {}), 403);
          yield* answersProblem(send.post(`/v1/volumes/${volume.id}/backups`, bob), 403);
          yield* answersProblem(send.delete(`/v1/backups/${spare}`, bob), 403);

          const restored = yield* send.post(`/v1/backups/${kept}/restore`, cookie, {
            keepStopped: true,
          });
          assert.strictEqual(restored.status, 202);
          yield* decodeAccepted(restored.json);

          const deleteSpare = (who: string) => send.delete(`/v1/backups/${spare}`, who);
          yield* answers(deleteSpare(cookie), 204);
          yield* answersProblem(send.get(`/v1/backups/${spare}`, cookie), 404);
          const stranger = yield* deleteSpare(bob);
          yield* answersProblem(Effect.succeed(stranger), 404);
          const unkeyed = yield* send.delete(`/v1/backups/${spare}`, cookie);
          yield* answersProblem(Effect.succeed(unkeyed), 404);
          assert.deepInclude(unkeyed.json, { id: spare });
        },
        { helpers: quiet },
      ),
    );

    it.effect(
      "lets a data-write role back up without reading config, gated on the engine",
      withSeed(
        function* ({ send, cookie, project }, { admin, org }) {
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, volume.id);
          const other = yield* elsewhere(send, cookie);
          const theirs = yield* makeVolume(send, cookie, other.project.id, "theirs");
          const role = yield* send
            .post(`/v1/orgs/${org}/roles`, cookie, {
              name: "Archivist",
              levels: { ...NO_LEVELS, data: "write" },
            })
            .pipe(bodyAs(Access.Role));
          yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
          const bob = yield* signIn(send, "bob");
          const backUp = (id: typeof volume.id) => send.post(`/v1/volumes/${id}/backups`, bob);

          yield* answersProblem(send.get(`/v1/volumes/${volume.id}`, bob), 403);
          yield* TestLifecycle.engineDown;
          yield* answersProblem(backUp(volume.id), 503);
          yield* answersProblem(backUp(theirs.id), 404);
          yield* TestLifecycle.engineUp(false);
          yield* answersProblem(backUp(theirs.id), 404);
          yield* answers(backUp(volume.id), 202);
        },
        { helpers: quiet },
      ),
    );
  });

  describe("a role on one server", () => {
    it.effect(
      "lets a Host run their server's volumes and delete it, never a volume shared beyond it",
      withSeed(
        function* ({ send, cookie, project, first, second }, { admin }) {
          const volumeOf = Effect.fn(function* (name: string, mounters: ReadonlyArray<string>) {
            const volume = yield* makeVolume(send, cookie, project.id, name);
            yield* TestLifecycle.prepare(admin, volume.id);
            for (const unit of [first, second]) {
              if (mounters.includes(unit.name))
                yield* TestLifecycle.mount(unit.id, volume.id, `/${name}`);
            }
            return volume;
          });
          const world = yield* volumeOf("world", ["first"]);
          const logs = yield* volumeOf("logs", ["first"]);
          const shared = yield* volumeOf("shared", ["first", "second"]);
          const kept = yield* TestLifecycle.backedUp(world.id);
          const spare = yield* TestLifecycle.backedUp(world.id);
          const theirs = yield* TestLifecycle.backedUp(shared.id);
          yield* inviteBob(send, cookie, Access.unitScope(first.id), Access.HOST_ROLE_ID);
          const bob = yield* signIn(send, "bob");

          const listed = yield* send
            .get(`/v1/projects/${project.id}/backups`, bob)
            .pipe(bodyAs(Backups.BackupList));
          assert.sameMembers(
            Arr.map(listed.backups, (backup) => backup.id),
            [kept, spare],
          );
          const volumes = yield* send
            .get(`/v1/projects/${project.id}/volumes`, bob)
            .pipe(bodyAs(Runtime.VolumeList));
          assert.deepStrictEqual(
            Arr.map(volumes.volumes, (volume) => volume.name),
            ["logs", "world"],
          );
          // Each locks the server: one runs to its end before the next starts.
          const backing = yield* accepted(send.post(`/v1/volumes/${logs.id}/backups`, bob));
          const restoring = yield* accepted(
            send.post(`/v1/backups/${kept}/restore`, bob, { keepStopped: true }),
          );
          // Both are filed on their server, which they read; the shared volume's is the project's.
          const others = yield* accepted(send.post(`/v1/volumes/${shared.id}/backups`, cookie));
          yield* answers(send.get(`/v1/operations/${backing}`, bob), 200);
          yield* answers(send.get(`/v1/operations/${restoring}`, bob), 200);
          yield* answersProblem(send.get(`/v1/operations/${others}`, bob), 404);
          yield* answers(send.delete(`/v1/backups/${spare}`, bob), 204);

          for (const call of [
            send.get(`/v1/volumes/${shared.id}`, bob),
            send.get(`/v1/backups/${theirs}`, bob),
            send.post(`/v1/volumes/${shared.id}/backups`, bob),
            send.delete(`/v1/backups/${theirs}`, bob),
            send.delete(`/v1/volumes/${shared.id}`, bob),
          ]) {
            const told = yield* call.pipe(
              Effect.tap((sent) => answersProblem(Effect.succeed(sent), 403)),
              bodyAs(Told),
            );
            assert.notInclude(told.detail, second.id, "names no server they lack");
            for (const right of told.missing) {
              if (right.kind !== "person") assert.notInclude(right.scope, second.id);
            }
          }
          // Deleting a volume is the project's, as creating one is: only an unmounted one goes.
          const checked = yield* send
            .post("/v1/checks", bob, {
              checks: [{ action: "volume.delete", targets: { volume: world.id } }],
            })
            .pipe(bodyAs(Access.CheckResult));
          assert.deepStrictEqual(
            Arr.map(checked.decisions, (decision) => [decision.status, decision.missing]),
            [
              [
                "deny",
                [
                  {
                    kind: "permission",
                    permission: "volumes.delete",
                    scope: `project:${project.id}`,
                  },
                ],
              ],
            ],
          );
          const deleting = yield* send.delete(`/v1/backups/${theirs}`, bob).pipe(bodyAs(Told));
          assert.deepStrictEqual(deleting, {
            detail: "Missing rights. Another server uses this volume.",
            missing: [
              { kind: "permission", permission: "backups.manage", scope: `project:${project.id}` },
            ],
          });

          const custom = yield* send.delete(`/v1/units/${first.id}`, bob);
          yield* answersProblem(Effect.succeed(custom), 403);
          assert.deepInclude(custom.json, {
            missing: [
              { kind: "permission", permission: "servers.custom", scope: `unit:${first.id}` },
            ],
          });
          const revision = yield* TestLifecycle.recipeRevision();
          yield* TestStore.write(
            SqlClient.SqlClient.use(
              (sql) => sql`
                UPDATE unit SET recipe_id = (SELECT recipe_id FROM recipe_revision WHERE id = ${revision})
                WHERE id = ${first.id}
              `,
            ),
          );
          // A server that starts after theirs holds the delete back, unnamed: they do not see it.
          const dependency = (sql: SqlClient.SqlClient) => sql`
            INSERT INTO unit_dependency (unit_id, starts_after_unit_id)
            VALUES (${second.id}, ${first.id})
          `;
          yield* TestStore.write(SqlClient.SqlClient.use(dependency));
          const held = yield* send.delete(`/v1/units/${first.id}`, bob);
          yield* answersProblem(Effect.succeed(held), 422);
          assert.deepInclude(held.json, {
            detail: "1 server starts after first. Change their start order first.",
          });
          const told = yield* send.delete(`/v1/units/${first.id}`, cookie);
          assert.deepInclude(told.json, {
            detail: "second starts after first. Change their start order first.",
          });
          yield* TestStore.write(
            SqlClient.SqlClient.use((sql) => sql`DELETE FROM unit_dependency`),
          );
          const gone = yield* accepted(send.delete(`/v1/units/${first.id}`, bob));
          // Their only grant went with the server: they still read how the delete ended.
          yield* answers(send.get(`/v1/operations/${gone}`, bob), 200);
        },
        { helpers: quiet },
      ),
    );

    it.effect(
      "files a volume's work on the one server that mounts it, and its alerts on the project",
      withSeed(
        function* ({ send, cookie, project, first, second }, { admin, org }) {
          const world = yield* makeVolume(send, cookie, project.id, "world");
          const shared = yield* makeVolume(send, cookie, project.id, "shared");
          for (const volume of [world, shared]) yield* TestLifecycle.prepare(admin, volume.id);
          yield* TestLifecycle.mount(first.id, world.id, "/world");
          yield* TestLifecycle.mount(first.id, shared.id, "/shared");
          yield* TestLifecycle.mount(second.id, shared.id, "/shared");
          yield* inviteBob(send, cookie, Access.unitScope(first.id), Access.HOST_ROLE_ID);
          const bob = yield* signIn(send, "bob");

          const backing = yield* accepted(send.post(`/v1/volumes/${world.id}/backups`, bob));
          const exporting = yield* accepted(
            send.post(`/v1/volumes/${world.id}/backups?kind=export`, bob),
          );
          const backups = yield* BackupsService;
          const operations = yield* OperationRunner;
          const scheduled = yield* backups.scheduled(world.id);
          const ended = yield* Effect.orDie(operations.awaitOperation(scheduled));
          const others = yield* accepted(send.post(`/v1/volumes/${shared.id}/backups`, cookie));

          const listed = (who: string) =>
            send
              .get(`/v1/operations?scope=${Access.orgScope(org)}`, who)
              .pipe(bodyAs(Runtime.OperationList));
          const theirs = Arr.map((yield* listed(bob)).operations, (operation) => operation.id);
          assert.includeMembers(theirs, [backing, exporting, scheduled]);
          assert.notInclude(theirs, others);
          // Whoever holds the project still sees all of it, in the project's own list too.
          const whole = yield* send
            .get(`/v1/operations?scope=${Access.projectScope(project.id)}`, cookie)
            .pipe(bodyAs(Runtime.OperationList));
          assert.includeMembers(
            Arr.map(whole.operations, (operation) => operation.id),
            [backing, exporting, scheduled, others],
          );
          yield* answers(send.get(`/v1/operations/${backing}/log`, bob), 200);
          yield* answersProblem(send.get(`/v1/operations/${others}/log`, bob), 404);

          const history = yield* send
            .get(`/v1/history?scope=${Access.orgScope(org)}`, bob)
            .pipe(bodyAs(History.HistoryPage));
          assert.include(
            Arr.map(history.entries, (entry) => entry.operationId),
            exporting,
          );
          // The fake node keeps no archive: the scheduled backup fails. Its alert is the volume's,
          // filed on the project as always: it outlives the server, and their server's operations
          // already say the backup failed.
          assert.strictEqual(ended.state, "failed");
          const alerted = (who: string) =>
            send.get(`/v1/alerts?scope=${Access.orgScope(org)}`, who).pipe(
              bodyAs(Alerts.AlertList),
              Effect.map((list) =>
                Arr.map(list.alerts, (alert) => [alert.kind, alert.subject, alert.scope]),
              ),
            );
          const failedWorld = ["backup_failed", `volume:${world.id}`, `project:${project.id}`];
          assert.notDeepInclude(yield* alerted(bob), failedWorld);
          assert.deepInclude(yield* alerted(cookie), failedWorld);
          yield* accepted(send.delete(`/v1/units/${first.id}`, cookie));
          const open = yield* send
            .get(`/v1/alerts?scope=${Access.orgScope(org)}&state=open`, cookie)
            .pipe(bodyAs(Alerts.AlertList));
          assert.deepInclude(
            Arr.map(open.alerts, (alert) => [alert.kind, alert.subject, alert.scope]),
            failedWorld,
          );
        },
        { helpers: quiet },
      ),
    );

    it.effect(
      "lets whoever started a volume's work on the project retry or abandon it, as it was checked",
      withSeed(
        function* ({ send, cookie, project, first, second }, { admin }) {
          const shared = yield* makeVolume(send, cookie, project.id, "shared");
          yield* TestLifecycle.prepare(admin, shared.id);
          for (const unit of [first, second]) {
            yield* TestLifecycle.mount(unit.id, shared.id, "/shared");
          }
          const membership = yield* inviteBob(
            send,
            cookie,
            Access.unitScope(first.id),
            Access.HOST_ROLE_ID,
          );
          const onSecond = yield* send
            .post("/v1/memberships", cookie, {
              personId: membership.person.id,
              scope: Access.unitScope(second.id),
              roleId: Access.HOST_ROLE_ID,
            })
            .pipe(bodyAs(Access.Membership));
          const bob = yield* signIn(send, "bob");
          const authenticator = yield* Authenticator;
          const { principal } = yield* authenticator.login("bob", TestAccess.PASSWORD);
          // Shared, the volume's work is the project's, which they cannot read: they started it.
          const scope = Access.projectScope(project.id);
          const stuck = (unit: typeof first.id) =>
            TestLifecycle.stuckOperation(principal, unit, { volume: shared.id, scope });
          const recover = (operation: string, decision: "retry" | "abandon") =>
            send.post(`/v1/operations/${operation}/recover`, bob, { decision });

          const started = yield* stuck(first.id);
          // They follow how it goes, not the project's logs it prints.
          yield* TestLifecycle.recordWorkerLog(started, "copied the shared volume");
          const followed = yield* send
            .get(`/v1/operations/${started}`, bob)
            .pipe(bodyAs(Runtime.OperationSnapshot));
          assert.isFalse(followed.operation.steps[0]?.hasLogs);
          yield* answersProblem(send.get(`/v1/operations/${started}/log`, bob), 403);
          assert.isTrue(
            (yield* send
              .get(`/v1/operations/${started}`, cookie)
              .pipe(bodyAs(Runtime.OperationSnapshot))).operation.steps[0]?.hasLogs,
          );
          yield* answers(recover(started, "retry"), 200);
          const operations = yield* OperationRunner;
          yield* Effect.orDie(operations.awaitOperation(started));
          yield* answers(recover(started, "abandon"), 200);
          // Its own stored checks still apply: without the second server, it stays.
          const held = yield* stuck(second.id);
          yield* answers(send.delete(`/v1/memberships/${onSecond.id}`, cookie), 204);
          yield* answersProblem(recover(held, "abandon"), 403);
          yield* answersProblem(send.post(`/v1/operations/${held}/cancel`, bob), 409);
        },
        { helpers: quiet },
      ),
    );

    it.effect(
      "re-checks the backup a restore reads from where it writes, and on every recovery",
      withSeed(
        function* ({ send, cookie, project, first, second }, { admin }) {
          const world = yield* makeVolume(send, cookie, project.id, "world");
          const logs = yield* makeVolume(send, cookie, project.id, "logs");
          for (const [unit, volume] of [
            [first, world],
            [second, logs],
          ] as const) {
            yield* TestLifecycle.prepare(admin, volume.id);
            yield* TestLifecycle.mount(unit.id, volume.id, `/${volume.name}`);
          }
          const source = yield* TestLifecycle.backedUp(logs.id);
          const membership = yield* inviteBob(
            send,
            cookie,
            Access.unitScope(first.id),
            Access.HOST_ROLE_ID,
          );
          yield* answers(
            send.post("/v1/memberships", cookie, {
              personId: membership.person.id,
              scope: Access.unitScope(second.id),
              roleId: Access.HOST_ROLE_ID,
            }),
            201,
          );
          const bob = yield* signIn(send, "bob");
          const restoring = yield* accepted(
            send.post(`/v1/backups/${source}/restore`, bob, {
              keepStopped: true,
              volumeId: world.id,
            }),
          );
          // Reaching the target no longer means reaching every backup of its project.
          const operations = yield* OperationRunner;
          const record = yield* Effect.orDie(operations.awaitOperation(restoring));
          assert.deepInclude(
            Arr.map(record.requiredChecks, ({ action, targets }) => ({ action, targets })),
            {
              action: "backup.list",
              targets: { scope: Access.projectScope(project.id), resource: source },
            },
          );
        },
        { helpers: quiet },
      ),
    );

    it.effect(
      "lets a Viewer list their server's backups, and neither download nor delete them",
      withSeed(
        function* ({ send, cookie, project, first }, { admin }) {
          const world = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, world.id);
          yield* TestLifecycle.mount(first.id, world.id, "/data");
          const kept = yield* TestLifecycle.backedUp(world.id);
          yield* inviteBob(send, cookie, Access.unitScope(first.id), Access.VIEWER_ROLE_ID);
          const bob = yield* signIn(send, "bob");

          const listed = yield* send
            .get(`/v1/projects/${project.id}/backups`, bob)
            .pipe(bodyAs(Backups.BackupList));
          assert.deepStrictEqual(
            Arr.map(listed.backups, (backup) => backup.id),
            [kept],
          );
          yield* answers(send.get(`/v1/backups/${kept}`, bob), 200);
          yield* answersProblem(send.get(`/v1/backups/${kept}/archive`, bob), 403);
          yield* answersProblem(send.delete(`/v1/backups/${kept}`, bob), 403);
          yield* answersProblem(send.post(`/v1/volumes/${world.id}/backups`, bob), 403);
          yield* answersProblem(send.delete(`/v1/units/${first.id}`, bob), 403);
        },
        { helpers: quiet },
      ),
    );
  });
});
