import { Access, History, Ids, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { Authenticator } from "#access/Authenticator.ts";
import { ADMIN, NOWHERE, PASSWORD } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  answersProblem,
  asUnit,
  bodyAs,
  elsewhere,
  inviteBob,
  jsonText,
  makeVolume,
  seeded,
  signIn,
  testWith,
  mint,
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
  describe("GET /api/operations", () => {
    it.effect(
      "lists what the caller reads, newest first, a page at a time, filtered",
      withOperations(function* ({ send, cookie, org, project, first, stuck }) {
        const list = (query: string, who = cookie) =>
          send.get(`/api/operations?${query}`, who).pipe(bodyAs(Runtime.OperationList));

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
        yield* answersProblem(send.get("/api/operations?limit=0", cookie), 400);
      }),
    );

    it.effect(
      "shows nobody an operation they cannot read, nor its output",
      withOperations(function* ({ send, cookie, org, second, stuck }) {
        yield* inviteBob(send, cookie, Access.unitScope(second.id));
        const bob = yield* signIn(send, "bob");
        const listed = yield* send
          .get(`/api/operations?scope=${Access.orgScope(org)}`, bob)
          .pipe(bodyAs(Runtime.OperationList));
        assert.lengthOf(listed.operations, 0);
        assert.strictEqual(listed.nextBefore, null);
        const probed = yield* send
          .get(`/api/operations?scope=${Access.orgScope(org)}&before=${stuck}`, bob)
          .pipe(bodyAs(Runtime.OperationList));
        assert.lengthOf(probed.operations, 0);
        assert.strictEqual(probed.nextBefore, null);
        const anywhere = yield* send
          .get("/api/operations", bob)
          .pipe(bodyAs(Runtime.OperationList));
        assert.lengthOf(anywhere.operations, 0);
        assert.strictEqual(anywhere.nextBefore, null);
        yield* answersProblem(send.get(`/api/operations/${stuck}`, bob), 404);
        yield* answersProblem(send.get(`/api/operations/${stuck}/log`, bob), 404);
      }),
    );
  });

  describe("GET /api/operations/:operationId/log", () => {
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
        const path = `/api/operations/${started}`;
        const read = (who: string) => send.get(path, who).pipe(bodyAs(Runtime.OperationSnapshot));
        assert.isTrue((yield* read(bob)).operation.steps[0]?.hasLogs);
        yield* answers(send.get(`${path}/log`, bob), 200);

        // Still holding something on the node, but none of what its own readers read.
        yield* answers(
          send.patch(`/api/memberships/${membership.id}`, cookie, {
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
          .post(`/api/projects/${project.id}/units`, cookie, { name: "third", kind: "game" })
          .pipe(asUnit);
        const operatorOn = (unit: Ids.UnitId, personId: Ids.PersonId) =>
          send
            .post("/api/memberships", cookie, {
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
        const agent = yield* mint(send, bob, [
          ...elsewhereOnly,
          { scope: Access.unitScope(third.id), roleId: Access.OPERATOR_ROLE_ID },
        ]);
        const byCid = yield* TestLifecycle.stuckOperation(principal, second.id);
        const byAgent = yield* TestLifecycle.stuckOperation(
          { kind: "token", id: agent.token.id },
          third.id,
        );
        const read = (operation: Ids.OperationId, who: string) =>
          send(
            `/api/operations/${operation}`,
            who === agent.secret ? { bearer: who } : { cookie: who },
          );
        yield* answers(read(byCid, cid), 200);
        yield* answers(read(byAgent, agent.secret), 200);

        yield* answers(send.delete(`/api/memberships/${membership.id}`, cookie), 204);
        yield* answers(
          send.patch(`/api/me/tokens/${agent.token.id}`, bob, { grants: elsewhereOnly }),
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
      "reads each step's output after a cursor, and returns null when none was printed",
      withOperations(function* ({ send, cookie, project, stuck }) {
        const listed = yield* send
          .get(`/api/operations?scope=${Access.projectScope(project.id)}&state=done`, cookie)
          .pipe(bodyAs(Runtime.OperationList));
        const prepared = Arr.findFirst(listed.operations, (op) => op.kind === "volume.prepare");
        assert.isTrue(prepared._tag === "Some");
        if (prepared._tag === "None") return;
        const operation = prepared.value;
        assert.isNotNull(operation.outputCursor);

        const read = yield* send
          .get(`/api/operations/${operation.id}`, cookie)
          .pipe(bodyAs(Runtime.OperationSnapshot));
        const { machine, ...summary } = read.operation;
        assert.deepStrictEqual(summary, operation);
        assert.strictEqual(machine?.phase, "done");
        assert.strictEqual(machine?.next, "none");
        assert.deepStrictEqual(machine?.recovery, []);
        assert.strictEqual(machine?.history[0]?.event, "Submitted");
        assert.strictEqual(machine?.history.at(-1)?.event, "Completed");

        const log = yield* send
          .get(`/api/operations/${operation.id}/log`, cookie)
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
          .get(`/api/operations/${operation.id}/log?after=${operation.outputCursor}`, cookie)
          .pipe(bodyAs(Runtime.OperationLog));
        assert.lengthOf(since.entries, 0);
        assert.strictEqual(since.outputCursor, operation.outputCursor);

        const empty = yield* send
          .get(`/api/operations/${stuck}/log`, cookie)
          .pipe(bodyAs(Runtime.OperationLog));
        assert.deepStrictEqual(empty.entries, []);
        assert.strictEqual(empty.outputCursor, null);
      }),
    );
  });

  describe("GET /api/history", () => {
    it.effect(
      "filters visible entries before taking each page",
      withOperations(function* ({ send, cookie, org, project, first, second }) {
        const path = `/api/history?scope=${Access.orgScope(org)}`;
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
      "keeps the node's own history to node admin persons, a status read apart",
      withOperations(function* ({ send, cookie, org }) {
        const made = yield* send.post("/api/people", cookie, {
          username: "nina",
          password: "correct horse battery staple",
        });
        assert.strictEqual(made.status, 201);
        const nodeHistory = (who: { readonly cookie?: string; readonly bearer?: string }) =>
          send("/api/history?scope=node", who).pipe(bodyAs(History.HistoryPage));
        assert.isAbove((yield* nodeHistory({ cookie })).entries.length, 0);

        yield* inviteBob(send, cookie, Access.orgScope(org), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        const tokenOf = (owner: string) =>
          mint(send, owner, [{ scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID }]);
        const others = [
          { cookie: bob },
          { bearer: (yield* tokenOf(bob)).secret },
          { bearer: (yield* tokenOf(cookie)).secret },
        ];
        for (const who of others) {
          // Each reads the node's status, which shows nothing of what the node did.
          assert.strictEqual((yield* send("/api/node/status", who)).status, 200);
          assert.lengthOf((yield* nodeHistory(who)).entries, 0);
          const operations = yield* send("/api/operations?scope=node", who).pipe(
            bodyAs(Runtime.OperationList),
          );
          assert.lengthOf(operations.operations, 0);
        }
      }),
    );
  });
});
