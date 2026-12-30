import { Access, Catalog } from "@alloco/contract";
import { Authenticator } from "@alloco/server/access/Authenticator.ts";
import { ADMIN, select } from "@alloco/server/access/TestAccess.ts";
import {
  answers,
  answersProblem,
  as,
  asAdmin,
  Created,
  expectClosed,
  expectNext,
  harness,
  inviteBob,
  PASSWORD,
  seed,
  seeded,
  type Sent,
  sessionOf,
  signIn,
  bodyAs,
} from "@alloco/server/api/TestHttp.ts";
import { recipeYaml } from "@alloco/server/recipes/TestRecipes.ts";
import { CommitCoordinator } from "@alloco/server/store/Commit.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

const frames = (sent: Sent) =>
  sent.response.body._tag === "Stream"
    ? sent.response.body.stream.pipe(Stream.orDie, Stream.decodeText)
    : Effect.die("expected SSE").pipe(Stream.fromEffect);

layer(TestStore.platform, { buildPerTest: true })("labs/node/AccessBoundaries", (it) => {
  it.effect.each(["token", "session", "disabled account", "membership", "expiry"] as const)(
    "revalidates already-open event and console streams when revoking %s",
    (kind) =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send, connect } = yield* harness;
          const admin = yield* signIn(send);
          const { first } = yield* seed(send, admin, org);
          const seat = yield* inviteBob(send, admin, Access.orgScope(org), Access.OWNER_ROLE_ID);
          const login = yield* send("/api/auth/login", {
            method: "POST",
            json: { username: "bob", password: PASSWORD },
          });
          const session = yield* as(Access.SignedIn)(login.json);
          const cookie = sessionOf(login).value;
          const mint = yield* send
            .post("/api/me/tokens", cookie, {
              expiresAt: null,
              name: "watcher",
              grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
            })
            .pipe(bodyAs(Created));
          const credential = kind === "token" ? { bearer: mint.secret } : { cookie };
          if (kind === "expiry") {
            const now = yield* Clock.currentTimeMillis;
            const commits = yield* CommitCoordinator;
            yield* commits.commit(
              WriteSql.use((sql) =>
                sql`UPDATE session SET expires_at = ${now + 10_000} WHERE id = ${session.sessionId}`.pipe(
                  Effect.as({ result: undefined }),
                ),
              ),
            );
          }
          const sse = "/api/events?scope=all";
          const ws = `/api/units/${first.id}/console`;
          const opened = yield* send(sse, credential);
          assert.strictEqual(opened.status, 200);
          const { client } = yield* connect(ws, credential);
          if (client === undefined) return yield* Effect.die("console upgrade was refused");
          yield* expectNext(client, { type: "ready" });
          const rest = yield* frames(opened).pipe(Stream.toPull);
          const opening = yield* rest;
          assert.deepStrictEqual(opening, [": open\n\n"]);
          if (kind === "expiry") {
            yield* TestClock.adjust("10 seconds");
          } else {
            const end = {
              token: send.delete(`/api/me/tokens/${mint.token.id}`, cookie),
              session: send.delete(`/api/me/sessions/${session.sessionId}`, cookie),
              "disabled account": send.patch(`/api/people/${seat.person.id}`, admin, {
                disabled: true,
              }),
              membership: send.delete(`/api/memberships/${seat.id}`, admin),
            }[kind];
            yield* answers(end, kind === "disabled account" ? 200 : 204);
          }
          yield* expectClosed(client, 1008, kind === "expiry" ? "expired" : "forbidden");
          if (kind === "membership") {
            // Still signed in, Bob keeps his stream: it says his rights changed, and no more.
            const told = yield* rest;
            assert.match(told.join(""), /^id: \S+\nevent: capabilities\.invalidated\n[^\n]*\n\n$/u);
          } else {
            const tail = yield* Effect.succeed(rest).pipe(Stream.fromPull, Stream.runCollect);
            assert.deepStrictEqual(tail, []);
          }
          yield* answersProblem(
            send(`/api/units/${first.id}`, credential),
            kind === "membership" ? 404 : 401,
          );
        }),
      ),
  );

  it.effect("lets only one of two accounts redeem a first-run code", () =>
    TestLifecycle.bare(
      Effect.gen(function* () {
        const { send } = yield* harness;
        const authenticator = yield* Authenticator;
        const issued = yield* authenticator.createBootstrapToken;
        const token = Redacted.value(issued);
        const setUp = (username: string) =>
          send("/api/auth/bootstrap", {
            method: "POST",
            json: {
              token,
              username,
              password: PASSWORD,
              organisationName: "first",
              budget: ADMIN.budget,
            },
          });
        const results = yield* Effect.all([setUp("first"), setUp("second")], { concurrency: 2 });
        const statuses = Arr.sort(
          results.map(({ status }) => status),
          Order.Number,
        );
        const people = yield* select`SELECT count(*) FROM person`;
        const organisations = yield* select`SELECT count(*) FROM organisation`;
        assert.deepStrictEqual([statuses, people, organisations], [[201, 409], [[1]], [[1]]]);
      }),
    ),
  );

  it.effect("lets only one of two accounts redeem an invite, new or signed in", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, cookie } = yield* asAdmin;
        const scope = Access.orgScope(org);
        const invite = send
          .post("/api/invites", cookie, { scope, roleId: Access.VIEWER_ROLE_ID })
          .pipe(bodyAs(Access.InviteCreated));
        const accept = (code: string, username: string) =>
          send("/api/invites/accept", {
            method: "POST",
            json: { code, username, password: PASSWORD },
          });
        const signedIn = Effect.fnUntraced(function* (username: string) {
          yield* answers(send.post("/api/people", cookie, { username, password: PASSWORD }), 201);
          return yield* signIn(send, username);
        });
        const [ada, ben] = [yield* signedIn("ada"), yield* signedIn("ben")];
        const { code } = yield* invite;
        const { code: other } = yield* invite;
        const races = [
          [accept(code, "first"), accept(code, "second")],
          [
            send.post("/api/me/invites/accept", ada, { code: other }),
            send.post("/api/me/invites/accept", ben, { code: other }),
          ],
        ] as const;
        for (const [index, race] of races.entries()) {
          const results = yield* Effect.all(race, { concurrency: 2 });
          assert.strictEqual(results.filter(({ status }) => status === 201).length, 1);
          assert.strictEqual(results.filter(({ status }) => status === 404).length, 1);
          const members = yield* select`SELECT count(*) FROM membership WHERE scope = ${scope}`;
          assert.deepStrictEqual(members, [[index + 2]]);
        }
      }),
    ),
  );

  it.effect("binds a child port to the named unit even across sibling projects", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, cookie: admin, project, first } = yield* seeded(org);
        const sibling = yield* send
          .post(`/api/orgs/${org}/projects`, admin, { name: "sibling" })
          .pipe(bodyAs(Catalog.Project));
        const unit = yield* send
          .post(`/api/projects/${sibling.id}/units`, admin, { name: "sibling-unit", kind: "app" })
          .pipe(bodyAs(Catalog.UnitChange));
        const foreign = yield* send
          .post(`/api/units/${unit.unit.id}/ports`, admin, { containerPort: 8080, protocol: "tcp" })
          .pipe(bodyAs(Catalog.UnitPort));
        yield* inviteBob(send, admin, Access.projectScope(project.id), Access.OWNER_ROLE_ID);
        const cookie = yield* signIn(send, "bob");
        const path = `/api/units/${first.id}/ports/${foreign.id}`;
        yield* answersProblem(send.patch(path, cookie, { hostPort: null }), 404);
        yield* answersProblem(send.delete(path, cookie), 404);
      }),
    ),
  );

  it.effect("binds a revision in the shared catalog to its recipe", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, cookie: admin } = yield* asAdmin;
        const recipe = (slug: string) =>
          send
            .post("/api/recipes", admin, { slug, name: slug, yaml: recipeYaml() })
            .pipe(bodyAs(Catalog.Recipe));
        const first = yield* recipe("paper");
        const second = yield* recipe("lobby");
        yield* inviteBob(send, admin, Access.orgScope(org));
        const cookie = yield* signIn(send, "bob");
        const revision = second.latestRevision.id;
        yield* answers(send.get(`/api/recipes/${second.id}/revisions/${revision}`, cookie), 200);
        yield* answersProblem(
          send.get(`/api/recipes/${first.id}/revisions/${revision}`, cookie),
          404,
        );
      }),
    ),
  );
});
