import { Access, Backups, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  inviteBob,
  makeVolume,
  type Sent,
  signIn,
  withSeed,
} from "./TestHttp.ts";

const decodeAccepted = as(Backups.OperationAccepted);
/** What a refusal says, and what it names as missing. */
const Told = Schema.Struct({ detail: Schema.String, missing: Schema.Array(Access.MissingRight) });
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
            .get(`/api/projects/${project.id}/backups`, bob)
            .pipe(bodyAs(Backups.BackupList));
          assert.sameMembers(
            Arr.map(listed.backups, (backup) => backup.id),
            [kept, spare],
          );
          const volumes = yield* send
            .get(`/api/projects/${project.id}/volumes`, bob)
            .pipe(bodyAs(Runtime.VolumeList));
          assert.deepStrictEqual(
            Arr.map(volumes.volumes, (volume) => volume.name),
            ["logs", "world"],
          );
          // Each locks the server: one runs to its end before the next starts.
          const backing = yield* accepted(send.post(`/api/volumes/${logs.id}/backups`, bob));
          const restoring = yield* accepted(
            send.post(`/api/backups/${kept}/restore`, bob, { keepStopped: true }),
          );
          // Both are filed on their server, which they read; the shared volume's is the project's.
          const others = yield* accepted(send.post(`/api/volumes/${shared.id}/backups`, cookie));
          yield* answers(send.get(`/api/operations/${backing}`, bob), 200);
          yield* answers(send.get(`/api/operations/${restoring}`, bob), 200);
          yield* answersProblem(send.get(`/api/operations/${others}`, bob), 404);
          yield* answers(send.delete(`/api/backups/${spare}`, bob), 204);

          for (const call of [
            send.get(`/api/volumes/${shared.id}`, bob),
            send.get(`/api/backups/${theirs}`, bob),
            send.post(`/api/volumes/${shared.id}/backups`, bob),
            send.delete(`/api/backups/${theirs}`, bob),
            send.delete(`/api/volumes/${shared.id}`, bob),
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
            .post("/api/checks", bob, {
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
          const deleting = yield* send.delete(`/api/backups/${theirs}`, bob).pipe(bodyAs(Told));
          assert.deepStrictEqual(deleting, {
            detail: "Missing rights. Another server uses this volume.",
            missing: [
              { kind: "permission", permission: "backups.manage", scope: `project:${project.id}` },
            ],
          });

          // A server that starts after theirs holds the delete back, unnamed: they do not see it.
          const dependency = (sql: WriteSql["Service"]) => sql`
            INSERT INTO unit_dependency (unit_id, starts_after_unit_id)
            VALUES (${second.id}, ${first.id})
          `;
          yield* TestStore.write(WriteSql.use(dependency));
          const held = yield* send.delete(`/api/units/${first.id}`, bob);
          yield* answersProblem(Effect.succeed(held), 422);
          assert.deepInclude(held.json, {
            detail: "1 server starts after first. Change their start order first.",
          });
          const told = yield* send.delete(`/api/units/${first.id}`, cookie);
          assert.deepInclude(told.json, {
            detail: "second starts after first. Change their start order first.",
          });
          yield* TestStore.write(WriteSql.use((sql) => sql`DELETE FROM unit_dependency`));
          const gone = yield* accepted(send.delete(`/api/units/${first.id}`, bob));
          // Their only grant went with the server: they still read how the delete ended.
          yield* answers(send.get(`/api/operations/${gone}`, bob), 200);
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
            send.post("/api/memberships", cookie, {
              personId: membership.person.id,
              scope: Access.unitScope(second.id),
              roleId: Access.HOST_ROLE_ID,
            }),
            201,
          );
          const bob = yield* signIn(send, "bob");
          const restoring = yield* accepted(
            send.post(`/api/backups/${source}/restore`, bob, {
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
  });
});
