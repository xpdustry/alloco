/**
 * An agent's once-allowed call runs only while the rows it targets stand as its owner saw them:
 * an edit to a target voids the approval, and an edit elsewhere, even to a row the payload names,
 * leaves it standing.
 */
import { Access, type Catalog, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  as,
  Created,
  elsewhere,
  harness,
  makeVolume,
  Pending,
  refused,
  type Request,
  seed,
  type Send,
  signIn,
} from "./TestHttp.ts";

type Call = readonly [path: string, request: Request];

interface Scene {
  readonly first: Catalog.Unit;
  readonly second: Catalog.Unit;
  /** A server of another organisation, which the agent's grants do not reach. */
  readonly foreign: Catalog.Unit;
}

interface Case {
  readonly name: string;
  readonly asked: (scene: Scene) => Call;
  /** What the owner does between their decision and the agent's retry. */
  readonly meanwhile: (scene: Scene) => Call;
  /** `stale`: the retry is refused; `runs`: what changed is not a target of the call. */
  readonly retried: "stale" | "runs";
}

const setVariable = (owner: string, value = "pve"): Call => [
  `${owner}/variables`,
  {
    method: "POST",
    json: { edits: [{ op: "set", key: "MODE", kind: "value", value, revision: null }] },
  },
];

const rename = (unit: Catalog.Unit): Call => [
  `/v1/units/${unit.id}`,
  { method: "PATCH", json: { name: "renamed", revision: unit.revision } },
];

const start = ({ first }: Scene): Call => [
  `/v1/units/${first.id}/actions/start`,
  { method: "POST" },
];

const CASES: ReadonlyArray<Case> = [
  {
    name: "start after the server was renamed",
    asked: start,
    meanwhile: ({ first }) => rename(first),
    retried: "stale",
  },
  {
    name: "start after the server's own variable changed",
    asked: start,
    meanwhile: ({ first }) => setVariable(`/v1/units/${first.id}`),
    retried: "stale",
  },
  {
    name: "start after another server's variable changed",
    asked: start,
    meanwhile: ({ second }) => setVariable(`/v1/units/${second.id}`),
    retried: "runs",
  },
  {
    name: "variable naming another organisation's server after that server changed",
    asked: ({ first, foreign }) => setVariable(`/v1/units/${first.id}`, foreign.id),
    meanwhile: ({ foreign }) => rename(foreign),
    retried: "runs",
  },
];

const quiet: TestLifecycle.Helpers = () => Effect.succeed({ exitCode: 0, logs: "" });

const owner = (send: Send, cookie: string, [path, request]: Call) =>
  Effect.tap(send(path, { ...request, cookie }), (sent) =>
    Effect.sync(() => assert.isBelow(sent.status, 300, path)),
  );

layer(TestStore.platform, { buildPerTest: true })("api/ApprovalTargets", (it) => {
  it.effect.each(CASES.map((row) => [row.name, row] as const))(
    "spends an agent's once-allowed %s only on targets its owner saw",
    ([, row]) =>
      TestLifecycle.world(
        ({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { first, second } = yield* seed(send, cookie, org);
            const { unit: foreign } = yield* elsewhere(send, cookie);
            yield* TestLifecycle.desire(first.id);
            const scene: Scene = { first, second, foreign };
            const minted = yield* send("/v1/me/tokens", {
              method: "POST",
              cookie,
              json: {
                name: "agent",
                grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
              },
            }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
            const [path, request] = row.asked(scene);
            const asAgent = { ...request, bearer: minted.secret };
            const asked = yield* send(path, asAgent);
            assert.strictEqual(asked.status, 202);
            const approval = yield* as(Pending)(asked.json);
            const decided = yield* send(`/v1/requests/${approval.requestId}/decisions`, {
              method: "POST",
              cookie,
              json: { decision: "allow_once" },
            });
            assert.strictEqual(decided.status, 200);
            yield* owner(send, cookie, row.meanwhile(scene));
            const retry = () =>
              send(path, { ...asAgent, headers: { "x-alloco-approval": approval.requestId } });
            if (row.retried === "stale") {
              const refusal = yield* refused(retry(), 409);
              assert.strictEqual(refusal.code, "approval_stale");
            } else {
              const ran = yield* retry();
              const again = yield* retry();
              assert.deepStrictEqual([ran.status < 300, again.status], [true, 403]);
            }
          }),
        { helpers: quiet },
      ),
  );

  it.effect(
    "leaves an agent's once-allowed backup deletion unspent while the deletion is refused",
    () =>
      TestLifecycle.world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const commits = yield* CommitCoordinator;
            const cookie = yield* signIn(send);
            const { project } = yield* seed(send, cookie, org);
            const volume = yield* makeVolume(send, cookie, project.id, "world");
            yield* TestLifecycle.prepare(admin, volume.id);
            const backup = yield* TestLifecycle.backedUp(volume.id);
            const minted = yield* send("/v1/me/tokens", {
              method: "POST",
              cookie,
              json: {
                name: "agent",
                grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
              },
            }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
            const remove = (approval?: Ids.RequestId) =>
              send(`/v1/backups/${backup}`, {
                method: "DELETE",
                bearer: minted.secret,
                ...(approval === undefined ? {} : { headers: { "x-alloco-approval": approval } }),
              });
            const approval = yield* Effect.flatMap(remove(), (sent) => as(Pending)(sent.json));
            yield* send(`/v1/requests/${approval.requestId}/decisions`, {
              method: "POST",
              cookie,
              json: { decision: "allow_once" },
            });
            // A restore waiting on a person reads the backup: its deletion is refused until it ends.
            const reading = (state: "running" | "done") =>
              commits.commit(
                Effect.as(
                  Effect.orDie(
                    SqlClient.SqlClient.use((sql) =>
                      state === "running"
                        ? Effect.andThen(
                            sql`INSERT INTO operations
                            (id, kind, actor, state, scope, source_backup_id, input_json, created_at)
                          VALUES ('op_00000000000000000000000001', 'volume.restore', 'system',
                            'needs_attention', 'node', ${backup}, '{}', 0)`,
                            sql`INSERT INTO operation_steps (operation_id, idx, tag, state, checkpoint_json)
                          VALUES ('op_00000000000000000000000001', 0, 'lifecycle.restore.replace',
                            'needs_attention',
                            json_object('input', json_object('backupId', ${backup})))`,
                          )
                        : sql`UPDATE operations SET state = 'cancelled', finished_at = 1
                        WHERE id = 'op_00000000000000000000000001'`,
                    ),
                  ),
                  { result: undefined },
                ),
              );
            yield* reading("running");
            const refusal = yield* refused(remove(approval.requestId), 409);
            yield* reading("done");
            const removed = yield* remove(approval.requestId);
            assert.deepStrictEqual([refusal.code, removed.status], ["backup_in_use", 204]);
          }),
        { helpers: quiet },
      ),
  );
});
