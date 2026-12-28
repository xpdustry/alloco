import { Access, Backups, History, Ids, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { Authenticator } from "#access/Authenticator.ts";
import { ADMIN, NOWHERE, PASSWORD } from "#access/TestAccess.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { appendHistory } from "#units/reconciler/ReconcileRows.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  answersProblem,
  asUnit,
  bodyAs,
  Created,
  elsewhere,
  inviteBob,
  jsonText,
  makeVolume,
  seeded,
  signIn,
  testWith,
} from "./TestHttp.ts";

const printing: TestLifecycle.Helpers = () =>
  Effect.succeed({ exitCode: 0, logs: "prepared the volume\n" });

const sorted = (ids: ReadonlyArray<string>) =>
  Arr.sort(ids, (a: string, b: string) => (a < b ? -1 : 1));

/**
 * `test`, on a project with a prepared volume (an operation with output) and a unit's
 * operation waiting on a person.
 */
const withOperations = testWith(({ admin, org }) => fixtureOf(admin, org), { helpers: printing });

const fixtureOf = Effect.fn("Operations.fixtureOf")(function* (
  admin: TestLifecycle.World["admin"],
  org: TestLifecycle.World["org"],
) {
  const { send, cookie, project, first, second } = yield* seeded(org);
  const volume = yield* makeVolume(send, cookie, project.id, "world");
  yield* TestLifecycle.prepare(admin, volume.id);
  const stuck = yield* TestLifecycle.stuckOperation(admin, first.id);
  return { send, cookie, admin, org, project, first, second, stuck };
});

layer(TestStore.platform, { buildPerTest: true })("operation and history routes", (it) => {
  describe("GET /v1/operations", () => {
    it.effect(
      "lists what the caller reads, newest first, a page at a time, filtered",
      withOperations(function* ({ send, cookie, org, project, first, stuck }) {
        const list = (query: string, who = cookie) =>
          send.get(`/v1/operations?${query}`, who).pipe(bodyAs(Runtime.OperationList));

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
        const rest = yield* list(`scope=${Access.orgScope(org)}&limit=1&before=${page.nextBefore}`);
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
        yield* answersProblem(send.get("/v1/operations?limit=0", cookie), 400);
      }),
    );

    it.effect(
      "shows nobody an operation they cannot read, nor its output",
      withOperations(function* ({ send, cookie, org, second, stuck }) {
        yield* inviteBob(send, cookie, Access.unitScope(second.id));
        const bob = yield* signIn(send, "bob");
        const listed = yield* send
          .get(`/v1/operations?scope=${Access.orgScope(org)}`, bob)
          .pipe(bodyAs(Runtime.OperationList));
        assert.lengthOf(listed.operations, 0);
        assert.strictEqual(listed.nextBefore, null);
        const probed = yield* send
          .get(`/v1/operations?scope=${Access.orgScope(org)}&before=${stuck}`, bob)
          .pipe(bodyAs(Runtime.OperationList));
        assert.lengthOf(probed.operations, 0);
        assert.strictEqual(probed.nextBefore, null);
        const anywhere = yield* send.get("/v1/operations", bob).pipe(bodyAs(Runtime.OperationList));
        assert.lengthOf(anywhere.operations, 0);
        assert.strictEqual(anywhere.nextBefore, null);
        yield* answersProblem(send.get(`/v1/operations/${stuck}`, bob), 404);
        yield* answersProblem(send.get(`/v1/operations/${stuck}/log`, bob), 404);
      }),
    );
  });

  describe("GET /v1/operations/:operationId/log", () => {
    it.effect(
      "only offers a step log to a viewer who can read it",
      withOperations(function* ({ send, cookie, org, first, stuck }) {
        const path = `/v1/operations/${stuck}`;
        const read = (who: string) => send.get(path, who).pipe(bodyAs(Runtime.OperationSnapshot));
        yield* TestLifecycle.recordWorkerLog(stuck, "  \n");
        assert.isFalse((yield* read(cookie)).operation.steps[0]?.hasLogs);
        yield* TestLifecycle.recordWorkerLog(stuck, "prepared the volume");
        assert.isTrue((yield* read(cookie)).operation.steps[0]?.hasLogs);

        const role = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, {
            name: "Watcher",
            permissions: [],
          })
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.unitScope(first.id), role.id);
        const bob = yield* signIn(send, "bob");
        const seen = (yield* read(bob)).operation;
        assert.isFalse(seen.steps[0]?.hasLogs);
        // A cursor into a log the route refuses would say how far it runs.
        assert.isNull(seen.outputCursor);
        assert.isNotNull((yield* read(cookie)).operation.outputCursor);
        yield* answersProblem(send.get(`${path}/log`, bob), 403);
      }),
    );

    it.effect(
      "shows whoever started an operation how it went, and its logs only while they read them",
      withOperations(function* ({ send, cookie }) {
        const membership = yield* inviteBob(
          send,
          cookie,
          Access.NODE_SCOPE,
          Access.NODE_ADMIN_ROLE_ID,
        );
        const bob = yield* signIn(send, "bob");
        const authenticator = yield* Authenticator;
        const { principal } = yield* authenticator.login("bob", PASSWORD);
        const started = yield* TestLifecycle.stuckOnNode(principal);
        yield* TestLifecycle.recordWorkerLog(started, "reconciled the gateway");
        const path = `/v1/operations/${started}`;
        const read = (who: string) => send.get(path, who).pipe(bodyAs(Runtime.OperationSnapshot));
        assert.isTrue((yield* read(bob)).operation.steps[0]?.hasLogs);
        yield* answers(send.get(`${path}/log`, bob), 200);

        // Still holding something on the node, but none of what its own readers read.
        yield* answers(
          send.patch(`/v1/memberships/${membership.id}`, cookie, {
            roleId: Access.VIEWER_ROLE_ID,
          }),
          200,
        );
        // Having started it shows how it went, and nothing the node's own readers alone read.
        const followed = yield* read(bob);
        assert.strictEqual(followed.operation.state, "needs_attention");
        assert.isFalse(followed.operation.steps[0]?.hasLogs);
        yield* answersProblem(send.get(`${path}/log`, bob), 403);
      }),
    );

    it.effect(
      "shows its starter nothing of an operation once nothing they hold reaches it",
      withOperations(function* ({ send, cookie, project, second }) {
        // Cid and Bob each hold something elsewhere, and are Operators on a server here.
        const other = yield* elsewhere(send, cookie);
        const third = yield* send
          .post(`/v1/projects/${project.id}/units`, cookie, { name: "third", kind: "game" })
          .pipe(asUnit);
        const operatorOn = (unit: Ids.UnitId, personId: Ids.PersonId) =>
          send
            .post("/v1/memberships", cookie, {
              personId,
              scope: Access.unitScope(unit),
              roleId: Access.OPERATOR_ROLE_ID,
            })
            .pipe(bodyAs(Access.Membership));
        const owner = Access.OWNER_ROLE_ID;
        const bobs = yield* inviteBob(send, cookie, Access.orgScope(other.org.id), owner);
        yield* operatorOn(third.id, bobs.person.id);
        const cids = yield* inviteBob(send, cookie, Access.orgScope(other.org.id), owner, "cid");
        const membership = yield* operatorOn(second.id, cids.person.id);
        const cid = yield* signIn(send, "cid");
        const { principal } = yield* Authenticator.use((auth) => auth.login("cid", PASSWORD));
        const bob = yield* signIn(send, "bob");
        const elsewhereOnly = [
          { scope: Access.orgScope(other.org.id), roleId: Access.VIEWER_ROLE_ID },
        ];
        const agent = yield* send
          .post("/v1/me/tokens", bob, {
            expiresAt: null,
            name: "agent",
            grants: [
              ...elsewhereOnly,
              { scope: Access.unitScope(third.id), roleId: Access.OPERATOR_ROLE_ID },
            ],
          })
          .pipe(bodyAs(Created));
        const byCid = yield* TestLifecycle.stuckOperation(principal, second.id);
        const byAgent = yield* TestLifecycle.stuckOperation(
          { kind: "token", id: agent.token.id },
          third.id,
        );
        const read = (operation: Ids.OperationId, who: string) =>
          send(
            `/v1/operations/${operation}`,
            who === agent.secret ? { bearer: who } : { cookie: who },
          );
        yield* answers(read(byCid, cid), 200);
        yield* answers(read(byAgent, agent.secret), 200);

        yield* answers(send.delete(`/v1/memberships/${membership.id}`, cookie), 204);
        yield* answers(
          send.patch(`/v1/me/tokens/${agent.token.id}`, bob, { grants: elsewhereOnly }),
          200,
        );
        // Each answer names its own request.
        const body = (sent: { readonly json: unknown }, id: string) =>
          Effect.map(jsonText(sent.json), (text) =>
            text.replace(/"instance":"[^"]*"/u, "").replaceAll(id, "op_unseen"),
          );
        const unseen = Ids.OperationId.make(`op_${NOWHERE}`);
        for (const [operation, who] of [
          [byCid, cid],
          [byAgent, agent.secret],
        ] as const) {
          const refused = yield* read(operation, who);
          yield* answersProblem(Effect.succeed(refused), 404);
          const missing = yield* read(unseen, who);
          assert.strictEqual(
            yield* body(refused, operation),
            yield* body(missing, unseen),
            "as an operation that never was",
          );
        }
      }),
    );

    it.effect(
      "keeps the logs of a deleted server's work for whoever reads its project",
      withOperations(function* ({ send, cookie, admin, project, second }) {
        const world = yield* makeVolume(send, cookie, project.id, "logs");
        yield* TestLifecycle.prepare(admin, world.id);
        yield* TestLifecycle.mount(second.id, world.id, "/logs");
        // The volume's one server holds its work: a backup there is filed on it.
        const backing = yield* send
          .post(`/v1/volumes/${world.id}/backups`, cookie)
          .pipe(bodyAs(Backups.OperationAccepted));
        const operations = yield* OperationRunner;
        yield* Effect.orDie(operations.awaitOperation(backing.operationId));
        yield* TestLifecycle.recordWorkerLog(backing.operationId, "backed up the volume");
        yield* inviteBob(send, cookie, Access.projectScope(project.id));
        const bob = yield* signIn(send, "bob");
        const path = `/v1/operations/${backing.operationId}`;
        const read = (who: string) => send.get(path, who).pipe(bodyAs(Runtime.OperationSnapshot));
        assert.strictEqual((yield* read(bob)).operation.scope, Access.unitScope(second.id));

        const gone = yield* send
          .delete(`/v1/units/${second.id}`, cookie)
          .pipe(bodyAs(Backups.OperationAccepted));
        yield* Effect.orDie(operations.awaitOperation(gone.operationId));
        for (const who of [cookie, bob]) {
          assert.isTrue((yield* read(who)).operation.steps[0]?.hasLogs);
          const log = yield* send.get(`${path}/log`, who).pipe(bodyAs(Runtime.OperationLog));
          assert.include(log.entries[0]?.output, "backed up the volume");
        }
      }),
    );

    it.effect(
      "reads each step's output after a cursor, and returns null when none was printed",
      withOperations(function* ({ send, cookie, project, stuck }) {
        const listed = yield* send
          .get(`/v1/operations?scope=${Access.projectScope(project.id)}&state=done`, cookie)
          .pipe(bodyAs(Runtime.OperationList));
        const prepared = Arr.findFirst(listed.operations, (op) => op.kind === "volume.prepare");
        assert.isTrue(prepared._tag === "Some");
        if (prepared._tag === "None") return;
        const operation = prepared.value;
        assert.isNotNull(operation.outputCursor);

        const read = yield* send
          .get(`/v1/operations/${operation.id}`, cookie)
          .pipe(bodyAs(Runtime.OperationSnapshot));
        const { machine, ...summary } = read.operation;
        assert.deepStrictEqual(summary, operation);
        assert.strictEqual(machine?.phase, "done");
        assert.strictEqual(machine?.next, "none");
        assert.deepStrictEqual(machine?.recovery, []);
        assert.strictEqual(machine?.history[0]?.event, "Submitted");
        assert.strictEqual(machine?.history.at(-1)?.event, "Completed");

        const log = yield* send
          .get(`/v1/operations/${operation.id}/log`, cookie)
          .pipe(bodyAs(Runtime.OperationLog));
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
        const since = yield* send
          .get(`/v1/operations/${operation.id}/log?after=${operation.outputCursor}`, cookie)
          .pipe(bodyAs(Runtime.OperationLog));
        assert.lengthOf(since.entries, 0);
        assert.strictEqual(since.outputCursor, operation.outputCursor);

        const empty = yield* send
          .get(`/v1/operations/${stuck}/log`, cookie)
          .pipe(bodyAs(Runtime.OperationLog));
        assert.deepStrictEqual(empty.entries, []);
        assert.strictEqual(empty.outputCursor, null);
      }),
    );

    it.effect("keeps a failed step's output once its operation ended", () => {
      const failing: TestLifecycle.Helpers = () =>
        Effect.succeed({ exitCode: 1, logs: "attempt 1 failed\n" });
      return TestLifecycle.world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const { send, cookie, project } = yield* seeded(org);
            const volume = yield* makeVolume(send, cookie, project.id, "flaky");
            yield* TestLifecycle.prepare(admin, volume.id);
            const ended = yield* send
              .get(`/v1/operations?scope=${Access.projectScope(project.id)}&state=failed`, cookie)
              .pipe(bodyAs(Runtime.OperationList));
            const op = ended.operations[0];
            assert.isDefined(op);
            if (op === undefined) return;

            const log = yield* send
              .get(`/v1/operations/${op.id}/log`, cookie)
              .pipe(bodyAs(Runtime.OperationLog));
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
    it.effect(
      "finds restart pairs, event wording and non-ASCII details",
      withOperations(function* ({ send, cookie, first }) {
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
          send.get(path + encodeURIComponent(words), cookie).pipe(
            bodyAs(History.HistoryPage),
            Effect.map((page) => page.entries.map((row) => row.verb)),
          );
        const restart = yield* verbs("restarted");
        assert.deepStrictEqual(restart, ["unit.start", "unit.stop"]);
        const failed = yield* verbs("alloco failed to start Équipe unavailable");
        assert.deepStrictEqual(failed, ["unit.start.failed"]);
        const ran = yield* verbs("ran a command");
        assert.deepStrictEqual(ran, ["unit.exec"]);
        yield* answersProblem(send.get(path + "%20", cookie), 400);
      }),
    );

    it.effect(
      "filters visible entries before taking each page",
      withOperations(function* ({ send, cookie, org, project, first, second }) {
        const path = `/v1/history?scope=${Access.orgScope(org)}`;
        const page = (query: string, who = cookie) =>
          send.get(path + query, who).pipe(bodyAs(History.HistoryPage));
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
        yield* answersProblem(send.get(path + "&category=missing", cookie), 400);
        yield* answersProblem(send.get(path + "&search=" + "a".repeat(129), cookie), 400);
        yield* inviteBob(send, cookie, Access.unitScope(second.id));
        const bob = yield* signIn(send, "bob");
        assert.isEmpty((yield* page("&search=first", bob)).entries);
        assert.isEmpty((yield* page("&category=projects", bob)).entries);
      }),
    );

    it.effect(
      "pages the entries filed where the caller reads, newest first",
      withOperations(function* ({ send, cookie, org, first, second, stuck }) {
        const recover = (operation: string) =>
          send.post(`/v1/operations/${operation}/recover`, cookie, { decision: "abandon" });
        const detail = () =>
          send.get(`/v1/operations/${stuck}`, cookie).pipe(bodyAs(Runtime.OperationSnapshot));
        const waiting = (yield* detail()).operation.machine;
        assert.strictEqual(waiting?.phase, "attention");
        assert.deepStrictEqual(waiting?.recovery, ["retry", "abandon"]);
        assert.strictEqual((yield* recover(stuck)).status, 200);
        const ended = (yield* detail()).operation.machine;
        assert.deepStrictEqual(
          ended?.history.slice(-3).map((row) => row.phase),
          ["abandoning", "ending", "cancelled"],
        );
        assert.deepStrictEqual(ended?.recovery, []);
        const history = (query: string, who = cookie) =>
          send.get(`/v1/history?${query}`, who).pipe(bodyAs(History.HistoryPage));

        const all = yield* history(`scope=${Access.orgScope(org)}`);
        const recovered = Arr.filter(all.entries, (entry) => entry.verb === "operation.recovered");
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
        yield* answersProblem(send.get("/v1/history", cookie), 400);
      }),
    );

    it.effect(
      "keeps the node's own history to node admin persons, a status read apart",
      withOperations(function* ({ send, cookie, org }) {
        const made = yield* send.post("/v1/people", cookie, {
          username: "nina",
          password: "correct horse battery staple",
        });
        assert.strictEqual(made.status, 201);
        const nodeHistory = (who: { readonly cookie?: string; readonly bearer?: string }) =>
          send("/v1/history?scope=node", who).pipe(bodyAs(History.HistoryPage));
        assert.isAbove((yield* nodeHistory({ cookie })).entries.length, 0);

        yield* inviteBob(send, cookie, Access.orgScope(org), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        const tokenOf = (owner: string) =>
          send
            .post("/v1/me/tokens", owner, {
              expiresAt: null,
              name: "agent",
              grants: [{ scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID }],
            })
            .pipe(bodyAs(Created));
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
            bodyAs(Runtime.OperationList),
          );
          assert.lengthOf(operations.operations, 0);
        }
      }),
    );

    it.effect(
      "names a token that acted with its owner",
      withOperations(function* ({ send, cookie, first, stuck }) {
        const token = yield* send
          .post("/v1/me/tokens", cookie, {
            expiresAt: null,
            name: "deploy-bot",
            grants: [{ scope: Access.unitScope(first.id), roleId: Access.OWNER_ROLE_ID }],
          })
          .pipe(bodyAs(Created));
        const recovered = yield* send(`/v1/operations/${stuck}/recover`, {
          method: "POST",
          bearer: token.secret,
          json: { decision: "abandon" },
        });
        assert.strictEqual(recovered.status, 200);

        const { entries } = yield* send
          .get(`/v1/history?scope=${Access.unitScope(first.id)}`, cookie)
          .pipe(bodyAs(History.HistoryPage));
        const byToken = entries.find((entry) => entry.verb === "operation.recovered");
        assert.strictEqual(byToken?.actor, `token:${token.token.id}`);
        assert.deepStrictEqual(byToken?.actorName, {
          name: "deploy-bot",
          ownerName: ADMIN.username,
        });
      }),
    );

    it.effect(
      "names no account that left the node, nor a token it owned",
      withOperations(function* ({ send, cookie, admin, project, first, second, stuck }) {
        const { person } = yield* inviteBob(
          send,
          cookie,
          Access.projectScope(project.id),
          Access.OWNER_ROLE_ID,
        );
        const bob = yield* signIn(send, "bob");
        const token = yield* send
          .post("/v1/me/tokens", bob, {
            expiresAt: null,
            name: "bob-bot",
            grants: [{ scope: Access.projectScope(project.id), roleId: Access.OWNER_ROLE_ID }],
          })
          .pipe(bodyAs(Created));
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
        const names = send.get(`/v1/history?scope=${Access.projectScope(project.id)}`, cookie).pipe(
          bodyAs(History.HistoryPage),
          Effect.map(({ entries }) =>
            Arr.map(
              Arr.filter(entries, (entry) => entry.verb === "operation.recovered"),
              (entry) => [entry.unitId, entry.actorName],
            ),
          ),
        );
        const present = yield* names;
        const matches = (search: string) =>
          send
            .get(`/v1/history?scope=${Access.projectScope(project.id)}&search=${search}`, cookie)
            .pipe(
              bodyAs(History.HistoryPage),
              Effect.map((page) => page.entries.length),
            );
        const byOwner = yield* matches("bob");
        assert.strictEqual(byOwner, 2);
        const byToken = yield* matches("bob-bot");
        assert.strictEqual(byToken, 1);
        const byDecision = yield* matches("abandon");
        assert.strictEqual(byDecision, 2);
        // One person's entries are their own and their tokens', whatever else narrows the page.
        const did = (query: string) =>
          send
            .get(
              `/v1/history?scope=${Access.projectScope(project.id)}&person=${person.id}${query}`,
              cookie,
            )
            .pipe(bodyAs(History.HistoryPage));
        const newest = yield* did("&search=abandon&limit=1");
        const older = yield* did(`&search=abandon&limit=1&before=${newest.nextBefore}`);
        assert.deepStrictEqual(
          Arr.map([...newest.entries, ...older.entries], (entry) => entry.actor),
          [`token:${token.token.id}`, `person:${person.id}`],
        );
        assert.isNull(older.nextBefore);
        assert.isEmpty((yield* did("&category=commands")).entries);
        assert.sameDeepMembers(present, [
          [first.id, { name: "bob", ownerName: null }],
          [second.id, { name: "bob-bot", ownerName: "bob" }],
        ]);

        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          WriteSql.use((sql) =>
            Effect.as(sql`UPDATE person SET deactivated_at = 1 WHERE username = 'bob'`, {
              result: undefined,
            }),
          ),
        );
        const gone = yield* names;
        const byRemovedName = yield* matches("bob");
        assert.strictEqual(byRemovedName, 0);
        // Their ID would otherwise still tell whose token it was.
        assert.isEmpty((yield* did("")).entries);
        assert.sameDeepMembers(gone, [
          [first.id, null],
          [second.id, null],
        ]);
      }),
    );
  });
});
