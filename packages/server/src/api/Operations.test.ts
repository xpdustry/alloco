import { Access, History, Ids, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

import { NO_LEVELS } from "#access/PermissionMatrix.ts";
import { ADMIN } from "#access/TestAccess.ts";
import { appendHistory } from "#lifecycle/reconciler/ReconcileRows.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answersProblem,
  as,
  Created,
  harness,
  inviteBob,
  makeVolume,
  seed,
  signIn,
} from "./TestHttp.ts";

const decodeList = as(Runtime.OperationList);
const decodeLog = as(Runtime.OperationLog);
const decodeHistory = as(History.HistoryPage);
const printing: TestLifecycle.Helpers = () =>
  Effect.succeed({ exitCode: 0, logs: "prepared the volume\n" });

const sorted = (ids: ReadonlyArray<string>) =>
  Arr.sort(ids, (a: string, b: string) => (a < b ? -1 : 1));

/**
 * `test`, on a project with a prepared volume (an operation with output) and a unit's
 * operation waiting on a person.
 */
const withOperations = <A, E, R>(
  test: (fixture: Effect.Success<ReturnType<typeof fixtureOf>>) => Effect.Effect<A, E, R>,
) =>
  TestLifecycle.world(({ admin, org }) => Effect.flatMap(fixtureOf(admin, org), test), {
    helpers: printing,
  });

const fixtureOf = Effect.fn("Operations.fixtureOf")(function* (
  admin: TestLifecycle.World["admin"],
  org: TestLifecycle.World["org"],
) {
  const { send } = yield* harness;
  const cookie = yield* signIn(send);
  const { project, first, second } = yield* seed(send, cookie, org);
  const volume = yield* makeVolume(send, cookie, project.id, "world");
  yield* TestLifecycle.prepare(admin, volume.id);
  const stuck = yield* TestLifecycle.stuckOperation(admin, first.id);
  return { send, cookie, admin, org, project, first, second, stuck };
});

layer(TestStore.platform, { buildPerTest: true })("operation and history routes", (it) => {
  describe("GET /v1/operations", () => {
    it.effect("lists what the caller reads, newest first, a page at a time, filtered", () =>
      withOperations(({ send, cookie, org, project, first, stuck }) =>
        Effect.gen(function* () {
          const list = (query: string, who = cookie) =>
            send(`/v1/operations?${query}`, { cookie: who }).pipe(
              Effect.flatMap((sent) => decodeList(sent.json)),
            );

          const all = yield* list(`scope=${Access.orgScope(org)}`);
          assert.strictEqual(all.nextBefore, null);
          assert.lengthOf(all.operations, 2);
          const kinds = sorted(Arr.map(all.operations, (operation) => operation.kind));
          assert.deepStrictEqual(kinds, ["test", "volume.prepare"]);
          for (const operation of all.operations) {
            assert.match(operation.actor, /^person:per_/u);
          }

          const page = yield* list(`scope=${Access.orgScope(org)}&limit=1`);
          assert.lengthOf(page.operations, 1);
          assert.isNotNull(page.nextBefore);
          const rest = yield* list(
            `scope=${Access.orgScope(org)}&limit=1&before=${page.nextBefore}`,
          );
          assert.lengthOf(rest.operations, 1);
          const paged = [...page.operations, ...rest.operations];
          assert.deepStrictEqual(
            sorted(Arr.map(paged, (operation) => operation.id)),
            sorted(Arr.map(all.operations, (operation) => operation.id)),
          );
          const after =
            rest.nextBefore === null
              ? []
              : (yield* list(`scope=${Access.orgScope(org)}&before=${rest.nextBefore}`)).operations;
          assert.lengthOf(after, 0);

          const waiting = yield* list("state=needs_attention");
          assert.deepStrictEqual(
            Arr.map(waiting.operations, (operation) => operation.id),
            [stuck],
          );
          const onUnit = yield* list(`scope=${Access.unitScope(first.id)}`);
          assert.deepStrictEqual(
            Arr.map(onUnit.operations, (operation) => operation.id),
            [stuck],
          );
          const onProject = yield* list(`scope=${Access.projectScope(project.id)}`);
          assert.lengthOf(onProject.operations, 2);
          assert.lengthOf((yield* list("scope=node")).operations, 0);
          yield* answersProblem(send("/v1/operations?limit=0", { cookie }), 400);
        }),
      ),
    );

    it.effect("shows nobody an operation they cannot read, nor its output", () =>
      withOperations(({ send, cookie, org, second, stuck }) =>
        Effect.gen(function* () {
          yield* inviteBob(send, cookie, Access.unitScope(second.id));
          const bob = yield* signIn(send, "bob");
          const listed = yield* send(`/v1/operations?scope=${Access.orgScope(org)}`, {
            cookie: bob,
          }).pipe(Effect.flatMap((sent) => decodeList(sent.json)));
          assert.lengthOf(listed.operations, 0);
          assert.strictEqual(listed.nextBefore, null);
          const probed = yield* send(
            `/v1/operations?scope=${Access.orgScope(org)}&before=${stuck}`,
            { cookie: bob },
          ).pipe(Effect.flatMap((sent) => decodeList(sent.json)));
          assert.lengthOf(probed.operations, 0);
          assert.strictEqual(probed.nextBefore, null);
          const anywhere = yield* send("/v1/operations", { cookie: bob }).pipe(
            Effect.flatMap((sent) => decodeList(sent.json)),
          );
          assert.lengthOf(anywhere.operations, 0);
          assert.strictEqual(anywhere.nextBefore, null);
          yield* answersProblem(send(`/v1/operations/${stuck}`, { cookie: bob }), 404);
          yield* answersProblem(send(`/v1/operations/${stuck}/log`, { cookie: bob }), 404);
        }),
      ),
    );
  });

  describe("GET /v1/operations/:operationId/log", () => {
    it.effect("only offers a step log to a viewer who can read it", () =>
      withOperations(({ send, cookie, org, first, stuck }) =>
        Effect.gen(function* () {
          const path = `/v1/operations/${stuck}`;
          const read = (who: string) =>
            send(path, { cookie: who }).pipe(
              Effect.flatMap((sent) => as(Runtime.OperationSnapshot)(sent.json)),
            );
          yield* TestLifecycle.recordWorkerLog(stuck, "  \n");
          assert.isFalse((yield* read(cookie)).operation.steps[0]?.hasLogs);
          yield* TestLifecycle.recordWorkerLog(stuck, "prepared the volume");
          assert.isTrue((yield* read(cookie)).operation.steps[0]?.hasLogs);

          const role = yield* send(`/v1/orgs/${org}/roles`, {
            method: "POST",
            cookie,
            json: { name: "Watcher", levels: { ...NO_LEVELS, power: "read" } },
          }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
          yield* inviteBob(send, cookie, Access.unitScope(first.id), role.id);
          const bob = yield* signIn(send, "bob");
          assert.isFalse((yield* read(bob)).operation.steps[0]?.hasLogs);
          yield* answersProblem(send(`${path}/log`, { cookie: bob }), 403);
        }),
      ),
    );

    it.effect(
      "reads each step's output after a cursor, and returns null when none was printed",
      () =>
        withOperations(({ send, cookie, project, stuck }) =>
          Effect.gen(function* () {
            const listed = yield* send(
              `/v1/operations?scope=${Access.projectScope(project.id)}&state=done`,
              { cookie },
            ).pipe(Effect.flatMap((sent) => decodeList(sent.json)));
            const prepared = Arr.findFirst(listed.operations, (op) => op.kind === "volume.prepare");
            assert.isTrue(prepared._tag === "Some");
            if (prepared._tag === "None") return;
            const operation = prepared.value;
            assert.isNotNull(operation.outputCursor);

            const read = yield* send(`/v1/operations/${operation.id}`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Runtime.OperationSnapshot)(sent.json)),
            );
            assert.deepStrictEqual(read.operation, operation);

            const log = yield* send(`/v1/operations/${operation.id}/log`, { cookie }).pipe(
              Effect.flatMap((sent) => decodeLog(sent.json)),
            );
            assert.isAbove(log.entries.length, 0);
            assert.strictEqual(log.outputCursor, operation.outputCursor);
            assert.deepStrictEqual(
              operation.steps.filter((step) => step.hasLogs).map((step) => step.index),
              log.entries.map((entry) => entry.step),
            );
            for (const entry of log.entries) {
              assert.strictEqual(entry.outcome, "exited");
              assert.strictEqual(entry.exitCode, 0);
              assert.include(entry.output, "prepared the volume");
            }
            const since = yield* send(
              `/v1/operations/${operation.id}/log?after=${operation.outputCursor}`,
              { cookie },
            ).pipe(Effect.flatMap((sent) => decodeLog(sent.json)));
            assert.lengthOf(since.entries, 0);
            assert.strictEqual(since.outputCursor, operation.outputCursor);

            const empty = yield* send(`/v1/operations/${stuck}/log`, { cookie }).pipe(
              Effect.flatMap((sent) => decodeLog(sent.json)),
            );
            assert.deepStrictEqual(empty.entries, []);
            assert.strictEqual(empty.outputCursor, null);
          }),
        ),
    );

    it.effect("keeps a failed step's output once its operation ended", () => {
      const failing: TestLifecycle.Helpers = () =>
        Effect.succeed({ exitCode: 1, logs: "attempt 1 failed\n" });
      return TestLifecycle.world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project } = yield* seed(send, cookie, org);
            const volume = yield* makeVolume(send, cookie, project.id, "flaky");
            yield* TestLifecycle.prepare(admin, volume.id);
            const ended = yield* send(
              `/v1/operations?scope=${Access.projectScope(project.id)}&state=failed`,
              { cookie },
            ).pipe(Effect.flatMap((sent) => decodeList(sent.json)));
            const op = ended.operations[0];
            assert.isDefined(op);
            if (op === undefined) return;

            const log = yield* send(`/v1/operations/${op.id}/log`, { cookie }).pipe(
              Effect.flatMap((sent) => decodeLog(sent.json)),
            );
            assert.isNotNull(log.outputCursor);
            const failed = Arr.last(log.entries);
            assert.isTrue(failed._tag === "Some");
            if (failed._tag === "None") return;
            assert.isTrue(op.steps.find((step) => step.index === failed.value.step)?.hasLogs);
            assert.deepInclude(failed.value, { attempts: 1, outcome: "exited", exitCode: 1 });
            assert.include(failed.value.output, "attempt 1 failed");
          }),
        { helpers: failing },
      );
    });
  });

  describe("GET /v1/history", () => {
    it.effect("finds restart pairs, event wording and non-ASCII details", () =>
      withOperations(({ send, cookie, first }) =>
        Effect.gen(function* () {
          const commits = yield* CommitCoordinator;
          const entry = { unitId: first.id, actor: "system" };
          yield* commits.commit(
            Effect.gen(function* () {
              const stop = yield* appendHistory({
                ...entry,
                at: 1,
                verb: "unit.stop",
                detail: { reason: "Restarting." },
              });
              const start = yield* appendHistory({
                ...entry,
                at: 2,
                verb: "unit.start",
                detail: {},
              });
              const failure = yield* appendHistory({
                ...entry,
                at: 3,
                verb: "unit.start.failed",
                detail: { reason: "Équipe unavailable" },
              });
              const command = yield* appendHistory({
                ...entry,
                at: 4,
                verb: "unit.exec",
                detail: { program: "java" },
              });
              const unrelated = yield* appendHistory({
                ...entry,
                at: 5,
                verb: "unit.start",
                detail: {},
              });
              return { result: undefined, events: [stop, start, failure, command, unrelated] };
            }),
          );
          const path = `/v1/history?scope=${Access.unitScope(first.id)}&search=`;
          const verbs = (words: string) =>
            send(path + encodeURIComponent(words), { cookie }).pipe(
              Effect.flatMap((sent) => decodeHistory(sent.json)),
              Effect.map((page) => page.entries.map((row) => row.verb)),
            );
          const restart = yield* verbs("restarted");
          assert.deepStrictEqual(restart, ["unit.start", "unit.stop"]);
          const failed = yield* verbs("alloco failed to start Équipe unavailable");
          assert.deepStrictEqual(failed, ["unit.start.failed"]);
          const ran = yield* verbs("ran a command");
          assert.deepStrictEqual(ran, ["unit.exec"]);
          yield* answersProblem(send(path + "%20", { cookie }), 400);
        }),
      ),
    );

    it.effect("filters visible entries before taking each page", () =>
      withOperations(({ send, cookie, org, project, first, second }) =>
        Effect.gen(function* () {
          const path = `/v1/history?scope=${Access.orgScope(org)}`;
          const page = (query: string, who = cookie) =>
            send(path + query, { cookie: who }).pipe(
              Effect.flatMap((sent) => decodeHistory(sent.json)),
            );
          const events = yield* page("&category=servers&search=CREATED&limit=1");
          assert.lengthOf(events.entries, 1);
          assert.isNotNull(events.nextBefore);
          const older = yield* page(
            `&category=servers&search=CREATED&limit=1&before=${events.nextBefore}`,
          );
          assert.isNull(older.nextBefore);
          assert.sameMembers(
            [...events.entries, ...older.entries].map((entry) => entry.unitId),
            [first.id, second.id],
          );
          const matching = yield* page(`&search=${ADMIN.username}+second&category=servers`);
          assert.deepStrictEqual(
            matching.entries.map((entry) => entry.unitId),
            [second.id],
          );
          const creation = yield* page(`&search=${project.name}&category=projects&limit=1`);
          assert.strictEqual(creation.entries[0]?.verb, "project.created");
          assert.isEmpty((yield* page("&search=%25")).entries);
          yield* answersProblem(send(path + "&category=missing", { cookie }), 400);
          yield* answersProblem(send(path + "&search=" + "a".repeat(129), { cookie }), 400);
          yield* inviteBob(send, cookie, Access.unitScope(second.id));
          const bob = yield* signIn(send, "bob");
          assert.isEmpty((yield* page("&search=first", bob)).entries);
          assert.isEmpty((yield* page("&category=projects", bob)).entries);
        }),
      ),
    );

    it.effect("pages the entries filed where the caller reads, newest first", () =>
      withOperations(({ send, cookie, org, first, second, stuck }) =>
        Effect.gen(function* () {
          const recover = (operation: string) =>
            send(`/v1/operations/${operation}/recover`, {
              method: "POST",
              cookie,
              json: { decision: "abandon" },
            });
          assert.strictEqual((yield* recover(stuck)).status, 200);
          const history = (query: string, who = cookie) =>
            send(`/v1/history?${query}`, { cookie: who }).pipe(
              Effect.flatMap((sent) => decodeHistory(sent.json)),
            );

          const all = yield* history(`scope=${Access.orgScope(org)}`);
          const recovered = Arr.filter(
            all.entries,
            (entry) => entry.verb === "operation.recovered",
          );
          assert.lengthOf(recovered, 1);
          assert.strictEqual(recovered[0]?.operationId, stuck);
          assert.strictEqual(recovered[0]?.unitId, first.id);
          assert.match(recovered[0]?.actor ?? "", /^person:per_/u);
          assert.deepStrictEqual(recovered[0]?.actorName, {
            name: ADMIN.username,
            ownerName: null,
          });
          assert.strictEqual(recovered[0]?.detail["decision"], "abandon");

          const ids: Array<string> = [];
          let before: string | null = null;
          do {
            const page: History.HistoryPage = yield* history(
              `scope=${Access.orgScope(org)}&limit=1${before === null ? "" : `&before=${before}`}`,
            );
            assert.isAtMost(page.entries.length, 1);
            ids.push(...Arr.map(page.entries, (entry) => entry.id));
            before = page.nextBefore;
          } while (before !== null);
          assert.deepStrictEqual(
            ids,
            Arr.map(all.entries, (entry) => entry.id),
          );

          const onUnit = yield* history(`scope=${Access.unitScope(first.id)}`);
          assert.isTrue(Arr.every(onUnit.entries, (entry) => entry.unitId === first.id));
          assert.isAbove(onUnit.entries.length, 0);

          yield* inviteBob(send, cookie, Access.unitScope(second.id));
          const bob = yield* signIn(send, "bob");
          // Bob reads the History of the server he was invited to, and nothing else's.
          const seenByBob = yield* history(`scope=${Access.orgScope(org)}`, bob);
          assert.isTrue(Arr.every(seenByBob.entries, (entry) => entry.unitId === second.id));
          assert.lengthOf((yield* history("scope=node", bob)).entries, 0);
          yield* answersProblem(send("/v1/history", { cookie }), 400);
        }),
      ),
    );

    it.effect("keeps the node's own history to node admin persons, a status read apart", () =>
      withOperations(({ send, cookie, org }) =>
        Effect.gen(function* () {
          const made = yield* send("/v1/people", {
            method: "POST",
            cookie,
            json: { username: "nina", password: "correct horse battery staple" },
          });
          assert.strictEqual(made.status, 201);
          const nodeHistory = (who: { readonly cookie?: string; readonly bearer?: string }) =>
            send("/v1/history?scope=node", who).pipe(
              Effect.flatMap((sent) => decodeHistory(sent.json)),
            );
          assert.isAbove((yield* nodeHistory({ cookie })).entries.length, 0);

          yield* inviteBob(send, cookie, Access.orgScope(org), Access.OWNER_ROLE_ID);
          const bob = yield* signIn(send, "bob");
          const tokenOf = (owner: string) =>
            send("/v1/me/tokens", {
              method: "POST",
              cookie: owner,
              json: {
                name: "agent",
                grants: [{ scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID }],
              },
            }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const others = [
            { cookie: bob },
            { bearer: (yield* tokenOf(bob)).secret },
            { bearer: (yield* tokenOf(cookie)).secret },
          ];
          for (const who of others) {
            // Each reads the node's status, which shows nothing of what the node did.
            assert.strictEqual((yield* send("/v1/node/status", who)).status, 200);
            assert.lengthOf((yield* nodeHistory(who)).entries, 0);
            const operations = yield* send("/v1/operations?scope=node", who).pipe(
              Effect.flatMap((sent) => decodeList(sent.json)),
            );
            assert.lengthOf(operations.operations, 0);
          }
        }),
      ),
    );

    it.effect("names a token that acted with its owner", () =>
      withOperations(({ send, cookie, first, stuck }) =>
        Effect.gen(function* () {
          const token = yield* send("/v1/me/tokens", {
            method: "POST",
            cookie,
            json: {
              name: "deploy-bot",
              grants: [{ scope: Access.unitScope(first.id), roleId: Access.OWNER_ROLE_ID }],
            },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const recovered = yield* send(`/v1/operations/${stuck}/recover`, {
            method: "POST",
            bearer: token.secret,
            json: { decision: "abandon" },
          });
          assert.strictEqual(recovered.status, 200);

          const { entries } = yield* send(`/v1/history?scope=${Access.unitScope(first.id)}`, {
            cookie,
          }).pipe(Effect.flatMap((sent) => decodeHistory(sent.json)));
          const byToken = entries.find((entry) => entry.verb === "operation.recovered");
          assert.strictEqual(byToken?.actor, `token:${token.token.id}`);
          assert.deepStrictEqual(byToken?.actorName, {
            name: "deploy-bot",
            ownerName: ADMIN.username,
          });
        }),
      ),
    );

    it.effect("names no account that left the node, nor a token it owned", () =>
      withOperations(({ send, cookie, admin, project, first, second, stuck }) =>
        Effect.gen(function* () {
          yield* inviteBob(send, cookie, Access.projectScope(project.id), Access.OWNER_ROLE_ID);
          const bob = yield* signIn(send, "bob");
          const token = yield* send("/v1/me/tokens", {
            method: "POST",
            cookie: bob,
            json: {
              name: "bob-bot",
              grants: [{ scope: Access.projectScope(project.id), roleId: Access.OWNER_ROLE_ID }],
            },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const other = yield* TestLifecycle.stuckOperation(admin, second.id);
          const recover = (
            operation: Ids.OperationId,
            who: { cookie: string } | { bearer: string },
          ) =>
            send(`/v1/operations/${operation}/recover`, {
              method: "POST",
              ...who,
              json: { decision: "abandon" },
            }).pipe(Effect.map((sent) => assert.strictEqual(sent.status, 200)));
          yield* recover(stuck, { cookie: bob });
          yield* recover(other, { bearer: token.secret });
          const names = send(`/v1/history?scope=${Access.projectScope(project.id)}`, {
            cookie,
          }).pipe(
            Effect.flatMap((sent) => decodeHistory(sent.json)),
            Effect.map(({ entries }) =>
              Arr.map(
                Arr.filter(entries, (entry) => entry.verb === "operation.recovered"),
                (entry) => [entry.unitId, entry.actorName],
              ),
            ),
          );
          const present = yield* names;
          const matches = (search: string) =>
            send(`/v1/history?scope=${Access.projectScope(project.id)}&search=${search}`, {
              cookie,
            }).pipe(
              Effect.flatMap((sent) => decodeHistory(sent.json)),
              Effect.map((page) => page.entries.length),
            );
          const byOwner = yield* matches("bob");
          assert.strictEqual(byOwner, 2);
          const byToken = yield* matches("bob-bot");
          assert.strictEqual(byToken, 1);
          const byDecision = yield* matches("abandon");
          assert.strictEqual(byDecision, 2);
          assert.sameDeepMembers(present, [
            [first.id, { name: "bob", ownerName: null }],
            [second.id, { name: "bob-bot", ownerName: "bob" }],
          ]);

          const commits = yield* CommitCoordinator;
          yield* commits.commit(
            SqlClient.SqlClient.use((sql) =>
              Effect.as(sql`UPDATE person SET deactivated_at = 1 WHERE username = 'bob'`, {
                result: undefined,
              }),
            ),
          );
          const gone = yield* names;
          const byRemovedName = yield* matches("bob");
          assert.strictEqual(byRemovedName, 0);
          assert.sameDeepMembers(gone, [
            [first.id, null],
            [second.id, null],
          ]);
        }),
      ),
    );
  });
});
