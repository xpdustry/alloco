import { Access, Backups, Catalog, Events, History, Ids, Runtime } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { TestClock } from "effect/testing";
import * as Tracer from "effect/Tracer";

import { Authenticator } from "#access/Authenticator.ts";
import { Authorizer, rightsChanged } from "#access/Authorizer.ts";
import { ADMIN, NOWHERE, select } from "#access/TestAccess.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import * as Alerts from "#ops/AlertService.ts";
import { recipeYaml } from "#recipes/TestRecipes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { EnginePhase } from "#units/EnginePhase.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  answersProblem,
  answerText,
  as,
  asUnit,
  bodyAs,
  Created,
  elsewhere,
  encodeJson,
  framesOf,
  harness,
  harnessWithAuthorizer,
  HOST,
  inviteBob,
  isCursor,
  jsonText,
  makeVolume,
  MiB,
  PASSWORD,
  PORT,
  Problem,
  PROJECT,
  refused,
  type Request,
  revisionAt,
  seed,
  type Sent,
  sessionOf,
  signIn,
  typeOf,
  watch,
  withAdmin,
  withApi,
  withSeed,
} from "./TestHttp.ts";

/** Commits `drafts` as the work that files them would. */
const publish = (...drafts: ReadonlyArray<Events.EventDraft>) =>
  CommitCoordinator.use((commits) =>
    commits.commit(Effect.succeed({ result: undefined, events: drafts })),
  );

/** Raises a token's expiry alert on its owner's account, as `TokenExpiry` does. */
const expiring = (person: Ids.PersonId, token: Ids.TokenId) =>
  CommitCoordinator.use((commits) =>
    commits.commit(
      Effect.map(
        Alerts.raise({
          kind: "token_expiring",
          severity: "warning",
          scope: `person:${person}`,
          subject: `token:${token}`,
          summary: "expires soon",
          detail: {},
          at: 0,
        }),
        (raised) => ({ result: String(raised.resourceId), events: [raised] }),
      ),
    ),
  );

/** A start of `unit` by `person` that failed, as its person is told. */
const startFailed = (person: Ids.PersonId, unit: Ids.UnitId) =>
  publish({
    type: "unit.start.failed",
    at: DateTime.makeUnsafe(0),
    scope: `person:${person}`,
    resourceId: unit,
    revision: null,
    data: { reason: "it fell over", actor: `person:${person}` },
  });

const pinsOf = (person: Ids.PersonId) =>
  publish(
    resourceChanged({
      scope: `person:${person}`,
      resourceId: null,
      revision: null,
      kind: "pins",
      now: 0,
    }),
  );

/** The frames `live` sends up to and with the first that includes `last`. */
const framesUntil = Effect.fn("Api.framesUntil")(function* (
  live: { readonly next: Effect.Effect<string> },
  last: string,
) {
  const frames: Array<string> = [];
  while (!frames.some((frame) => frame.includes(last))) {
    const next = yield* live.next;
    frames.push(next);
  }
  return frames;
});

/** What is left of a paused stream, read only now. */
const restOf = (pull: Effect.Effect<Arr.NonEmptyReadonlyArray<string>, Cause.Done>) =>
  pull.pipe(Effect.succeed, Stream.fromPull, Stream.runCollect, Effect.map(Arr.fromIterable));

/**
 * Runs `effect` from a fiber the test clock wakes. `TestClock.adjust` returns only once every
 * fiber that wake reached, transitively, has suspended, so whatever `effect` sets running (a
 * producer that frames ahead of its reader, say) has gone as far as it can.
 */
const quiesced = Effect.fn("Api.quiesced")(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const fiber = yield* Effect.forkChild(Effect.andThen(Effect.sleep("1 millis"), effect));
  yield* TestClock.adjust("1 millis");
  return yield* Fiber.join(fiber);
});

/**
 * An `Authorizer` whose reads as an armed person stop inside their pinned snapshot: each stopped read
 * announces itself on `reached` and waits for one `release`.
 */
const pausedReads = Effect.gen(function* () {
  const armed = yield* Ref.make<{
    readonly personId: Ids.PersonId | null;
    readonly times: number;
  }>({ personId: null, times: 0 });
  const reached = yield* Queue.unbounded<void>();
  const released = yield* Queue.unbounded<void>();
  const hold = (personId: Ids.PersonId) =>
    Ref.modify(armed, (current) =>
      current.personId === personId && current.times > 0
        ? [true, { personId, times: current.times - 1 }]
        : [false, current],
    ).pipe(
      Effect.flatMap((held) =>
        held ? Effect.andThen(Queue.offer(reached, undefined), Queue.take(released)) : Effect.void,
      ),
    );
  const layer = Layer.effect(
    Authorizer,
    Effect.map(Authorizer, (real) =>
      Authorizer.of({
        ...real,
        read: (principal, body) =>
          real.read(principal, (viewer) =>
            Effect.andThen(hold(viewer.actor.personId), body(viewer)),
          ),
        watch: (principal, body) =>
          real.watch(principal, (viewer, prove) =>
            Effect.andThen(hold(viewer.actor.personId), body(viewer, prove)),
          ),
      }),
    ),
  );
  return {
    layer,
    arm: (personId: Ids.PersonId, times = 1) => Ref.set(armed, { personId, times }),
    reached: Queue.take(reached),
    release: Queue.offer(released, undefined),
  };
});

/** Removes a membership as its route does, with its publication held until `published` is released. */
const removeHeld = Effect.fn("Api.removeHeld")(function* (
  membership: Access.Membership,
  scope: Access.Scope,
) {
  const commits = yield* CommitCoordinator;
  const durable = yield* Deferred.make<void>();
  const published = yield* Deferred.make<void>();
  const committing = yield* commits
    .commit(
      WriteSql.use((sql) =>
        Effect.gen(function* () {
          yield* sql`DELETE FROM membership WHERE id = ${membership.id}`;
          const rights = yield* rightsChanged({ scope, resourceId: membership.id });
          return {
            result: undefined,
            events: [rights],
            hotUpdates: [
              Effect.andThen(Deferred.succeed(durable, undefined), Deferred.await(published)),
            ],
          };
        }),
      ),
    )
    .pipe(Effect.forkScoped);
  yield* Deferred.await(durable);
  return {
    publish: Effect.andThen(Deferred.succeed(published, undefined), Fiber.join(committing)),
  };
});

const take = (sent: Sent, n: number) =>
  framesOf(sent).pipe(Stream.take(n), Stream.runCollect, Effect.map(Arr.fromIterable));
const rest = (sent: Sent) => framesOf(sent).pipe(Stream.runCollect, Effect.map(Arr.fromIterable));

const idOf = (frame: string) =>
  Option.getOrUndefined(
    Arr.findFirst(Str.split(frame, "\n"), (line) => Str.startsWith("id: ")(line)).pipe(
      Option.map((line) => Str.slice(4)(line)),
    ),
  );

const decodeStateFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(Events.UnitStateEvent));

/** One id of each kind a route can name. */
interface Scopes {
  readonly org: string;
  readonly project: string;
  readonly unit: string;
}

layer(TestStore.platform, { buildPerTest: true })("api", (it) => {
  describe("security", () => {
    it.effect(
      "guards every answer, refuses unknown hosts with 421",
      withApi(function* ({ send }) {
        const health = yield* send("/v1/live");
        assert.strictEqual(health.status, 200);
        assert.deepStrictEqual(health.json, { status: "ok", version: "0.0.0", buildId: "0.0.0" });
        assert.strictEqual(health.headers["x-frame-options"], "DENY");
        assert.strictEqual(health.headers["x-content-type-options"], "nosniff");
        assert.strictEqual(health.headers["referrer-policy"], "no-referrer");
        assert.strictEqual(health.headers["cache-control"], "no-store");
        assert.include(health.headers["content-security-policy"], "frame-ancestors 'none'");
        assert.include(health.headers["content-security-policy"], `ws://${HOST}`);

        const rebound = yield* send("/v1/live", { host: `evil.test:${PORT}` });
        assert.strictEqual(rebound.status, 421);
        assert.strictEqual(rebound.headers["content-type"], "application/problem+json");
        assert.strictEqual(rebound.headers["x-frame-options"], "DENY");
        yield* as(Problem)(rebound.json);

        const missing = yield* send("/v1/nowhere");
        assert.strictEqual(missing.status, 404);
        assert.strictEqual(missing.headers["content-type"], "application/problem+json");
        assert.strictEqual(missing.headers["x-content-type-options"], "nosniff");
        yield* as(Problem)(missing.json);

        const spec = yield* send("/openapi.json");
        assert.strictEqual(spec.status, 200);
        assert.isUndefined(spec.headers["cache-control"]);
      }),
    );

    it.effect(
      "refuses cookie mutations from other origins, not bearer ones",
      withAdmin(function* ({ send, cookie }, { org }) {
        const create = (request: Request) =>
          send(`/v1/orgs/${org}/projects`, { method: "POST", json: PROJECT, ...request });
        yield* answersProblem(create({ cookie, origin: false }), 403);
        yield* answersProblem(create({ cookie, origin: "https://evil.test" }), 403);
        yield* answersProblem(
          send(`/v1/orgs/${org}`, { cookie, origin: "https://evil.test" }),
          403,
        );
        yield* answersProblem(
          send(`/v1/orgs/${org}/projects`, { method: "POST", cookie, text: "not json" }),
          415,
        );
        yield* answers(create({ cookie }), 201);

        const minted = yield* send
          .post("/v1/me/tokens", cookie, {
            expiresAt: null,
            name: "ci",
            grants: [{ scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID }],
          })
          .pipe(bodyAs(Created));
        const bearer = yield* create({ bearer: minted.secret, json: { name: "from-ci" } });
        assert.strictEqual(bearer.status, 201);
        // A forged bearer never falls back to the cookie riding along.
        const forged = yield* create({ bearer: "tok_nope", cookie, json: { name: "forged" } });
        assert.strictEqual(forged.status, 401);
      }),
    );

    it.effect(
      "lists a token the organisations it holds a role in, not all its owner's",
      withAdmin(function* ({ send, cookie }, { org }) {
        const other = yield* send
          .post("/v1/orgs", cookie, { name: "friends", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        const listed = (request: Request) =>
          send("/v1/orgs", request).pipe(
            bodyAs(Access.OrganisationList),
            Effect.map(({ organisations }) => Arr.map(organisations, ({ id }) => id)),
          );
        const minted = yield* send
          .post("/v1/me/tokens", cookie, {
            expiresAt: null,
            name: "narrow",
            grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
          })
          .pipe(bodyAs(Created));
        const owners = yield* listed({ cookie });
        const narrow = yield* listed({ bearer: minted.secret });
        assert.sameMembers(owners, [org, other.id]);
        assert.deepStrictEqual(narrow, [org]);
        yield* answersProblem(send(`/v1/orgs/${other.id}`, { bearer: minted.secret }), 404);
      }),
    );
  });

  describe("auth", () => {
    it.effect("bootstraps, signs in with an HttpOnly cookie, reads /v1/me and signs out", () =>
      TestLifecycle.bare(
        Effect.gen(function* () {
          const { send, logged } = yield* harness;
          const authenticator = yield* Authenticator;
          const minted = yield* authenticator.createBootstrapToken;
          const code = Redacted.value(minted);
          const bootstrap = {
            token: code,
            username: ADMIN.username,
            password: PASSWORD,
            organisationName: ADMIN.organisationName,
            budget: ADMIN.budget,
          };
          const made = yield* send("/v1/auth/bootstrap", { method: "POST", json: bootstrap });
          assert.strictEqual(made.status, 201);
          yield* as(Access.Bootstrapped)(made.json);
          const again = yield* send("/v1/auth/bootstrap", { method: "POST", json: bootstrap });
          assert.strictEqual(again.status, 409);

          const login = yield* send("/v1/auth/login", {
            method: "POST",
            json: { username: ADMIN.username, password: PASSWORD },
          });
          assert.strictEqual(login.status, 200);
          const session = sessionOf(login);
          assert.isTrue(session.options?.httpOnly);
          assert.strictEqual(session.options?.sameSite, "lax");
          assert.isFalse(session.options?.secure);
          assert.strictEqual(session.options?.path, "/");

          const me = yield* send.get("/v1/me", session.value);
          assert.strictEqual(me.status, 200);
          const read = yield* as(Access.Me)(me.json);
          assert.strictEqual(read.person.username, ADMIN.username);
          assert.isTrue(isCursor(read.cursor));
          assert.deepStrictEqual(read.node, Access.Permission.literals);

          const out = yield* send.post("/v1/auth/logout", session.value);
          assert.strictEqual(out.status, 204);
          assert.strictEqual(sessionOf(out).value, "");

          // Revoking another session ends it.
          const primary = yield* signIn(send);
          const extra = yield* send("/v1/auth/login", {
            method: "POST",
            json: { username: ADMIN.username, password: PASSWORD },
          }).pipe(bodyAs(Access.SignedIn));
          yield* answers(send.delete(`/v1/me/sessions/${extra.sessionId}`, primary), 204);

          const gone = yield* send.get("/v1/me", session.value);
          assert.strictEqual(gone.status, 401);
          assert.strictEqual(gone.headers["content-type"], "application/problem+json");
          const problem = yield* as(Problem)(gone.json);
          assert.strictEqual(problem.type, "https://alloco.dev/problems/unauthenticated");

          const entries = yield* logged;
          const lines = Arr.join(entries, "\n");
          assert.include(lines, '"event":"http.request"');
          assert.notInclude(lines, session.value);
          assert.notInclude(lines, code);
          assert.notInclude(lines, PASSWORD);
        }),
      ),
    );

    it.effect(
      "answers malformed and unusable payloads as RFC 9457 problems",
      withAdmin(function* ({ send, cookie }, { org }) {
        const malformed = yield* send.post(`/v1/orgs/${org}/projects`, cookie, { name: "" });
        assert.strictEqual(malformed.status, 400);
        assert.strictEqual(malformed.headers["content-type"], "application/problem+json");
        const { project, first } = yield* seed(send, cookie, org);
        const retuned = yield* send.patch(`/v1/units/${first.id}`, cookie, {
          limits: { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 256 },
        });
        assert.strictEqual(
          retuned.status,
          400,
          "a change to what a server holds names its revision",
        );
        const unreachable = yield* send.post(`/v1/projects/${project.id}/units`, cookie, {
          name: "late",
          kind: "app",
          startsAfter: [`unt_${NOWHERE}`],
        });
        assert.strictEqual(unreachable.status, 422);
        assert.strictEqual(unreachable.headers["content-type"], "application/problem+json");
        const problem = yield* as(Problem)(unreachable.json);
        assert.strictEqual(problem.type, "https://alloco.dev/problems/validation");
        const hidden = yield* send.get(`/v1/units/unt_${NOWHERE}`, cookie);
        assert.strictEqual(hidden.status, 404);
      }),
    );
  });

  describe("resources", () => {
    it.effect(
      "round-trips organisations, projects, units, ports, recipes and variables",
      withAdmin(function* ({ send, cookie }, { org }) {
        const orgs = yield* send.get("/v1/orgs", cookie).pipe(bodyAs(Access.OrganisationList));
        assert.deepStrictEqual(
          Arr.map(orgs.organisations, (one) => one.id),
          [org],
        );
        const checks = yield* send
          .post("/v1/checks", cookie, {
            checks: [
              { action: "project.create", targets: { org } },
              { action: "node.health.read", targets: {} },
            ],
          })
          .pipe(bodyAs(Access.CheckResult));
        assert.deepStrictEqual(
          Arr.map(checks.decisions, (decision) => decision.status),
          ["allow", "allow"],
        );

        const recipe = yield* send
          .post("/v1/recipes", cookie, {
            slug: "mindustry",
            name: "Mindustry",
            yaml: recipeYaml("example"),
          })
          .pipe(bodyAs(Catalog.Recipe));
        const { project, first } = yield* seed(send, cookie, org);
        const renamed = yield* send
          .patch(`/v1/units/${first.id}`, cookie, { name: "lobby", revision: 1 })
          .pipe(asUnit);
        assert.deepStrictEqual([renamed.name, renamed.revision], ["lobby", 2]);
        assert.deepStrictEqual(renamed.limits, first.limits);

        yield* send.post(`/v1/orgs/${org}/port-ranges`, cookie, {
          fromPort: 30_000,
          toPort: 30_010,
        });
        const port = yield* send.post(`/v1/units/${first.id}/ports`, cookie, {
          containerPort: 6567,
          protocol: "udp",
          hostPort: 30_001,
        });
        assert.strictEqual(port.status, 201);
        const addedPort = yield* as(Catalog.UnitPort)(port.json);
        const ports = yield* send
          .get(`/v1/units/${first.id}/ports`, cookie)
          .pipe(bodyAs(Catalog.PortList));
        assert.deepStrictEqual(
          Arr.map(ports.ports, (one) => one.hostPort),
          [30_001],
        );
        yield* answers(send.delete(`/v1/units/${first.id}/ports/${addedPort.id}`, cookie), 204);

        const edited = yield* send.post(`/v1/projects/${project.id}/variables`, cookie, {
          edits: [
            { op: "set", key: "MODE", kind: "value", value: "pvp", revision: null },
            { op: "set", key: "RCON", kind: "secret", value: "s3cret-value", revision: null },
          ],
        });
        const editedText = yield* encodeJson(edited.json).pipe(Effect.orDie);
        assert.notInclude(editedText, "s3cret-value");
        const listed = yield* send
          .get(`/v1/projects/${project.id}/variables`, cookie)
          .pipe(bodyAs(Catalog.VariableList));
        assert.deepStrictEqual(
          Arr.map(listed.variables, (variable) => [variable.key, variable.value]),
          [
            ["MODE", "pvp"],
            ["RCON", null],
          ],
        );
        assert.notProperty(listed, "builtins");
        const onUnit = yield* send
          .get(`/v1/units/${first.id}/variables`, cookie)
          .pipe(bodyAs(Catalog.VariableList));
        assert.deepStrictEqual(onUnit.variables, []);
        assert.includeMembers(
          Arr.map(onUnit.builtins ?? [], (builtin) => builtin.key),
          ["ALLOCO_ORG", "ALLOCO_PROJECT", "ALLOCO_SERVER", "ALLOCO_DOMAIN", "ALLOCO_URL"],
        );
        const revealed = yield* send.post(
          `/v1/projects/${project.id}/variables/RCON/reveal`,
          cookie,
        );
        assert.strictEqual(revealed.status, 200);
        assert.deepStrictEqual(revealed.json, { value: "s3cret-value" });
        assert.strictEqual(revealed.headers["cache-control"], "no-store");
        yield* answersProblem(
          send.post(`/v1/projects/${project.id}/variables/MODE/reveal`, cookie),
          404,
        );

        const units = yield* send
          .get(`/v1/projects/${project.id}/units`, cookie)
          .pipe(bodyAs(Catalog.UnitList));
        assert.strictEqual(units.units.length, 2);
        assert.isTrue(isCursor(units.cursor));
        const health = yield* send.get("/v1/node/health", cookie);
        assert.strictEqual(health.status, 200);
        yield* answers(send.get(`/v1/recipes/${recipe.id}`, cookie), 200);
        yield* answers(send.delete(`/v1/units/${first.id}`, cookie), 202);
        yield* answers(send.delete(`/v1/projects/${project.id}`, cookie), 409);
      }),
    );

    it.effect(
      "makes up a secret, never returns it, and replaces one only by its revision",
      withAdmin(function* ({ send, cookie }, { org }) {
        const project = yield* send
          .post(`/v1/orgs/${org}/projects`, cookie, PROJECT)
          .pipe(bodyAs(Catalog.Project));
        const url = `/v1/projects/${project.id}/variables`;
        const generate = (extra: object) =>
          send.post(url, cookie, { edits: [{ op: "generate", key: "RCON", ...extra }] });
        const reveal = Effect.fnUntraced(function* () {
          const { json } = yield* send.post(`${url}/RCON/reveal`, cookie);
          return (yield* as(Catalog.RevealedSecret)(json)).value;
        });

        const made = yield* generate({ revision: null });
        assert.strictEqual(made.status, 200);
        const [variable] = yield* as(Schema.Array(Catalog.Variable))(made.json);
        assert.isDefined(variable);
        assert.deepInclude(variable, { key: "RCON", kind: "secret", value: null });
        const first = yield* reveal();
        assert.match(first, /^[A-Za-z0-9]{32}$/u);
        const answered = yield* encodeJson(made.json).pipe(Effect.orDie);
        assert.notInclude(answered, first);

        const again = yield* generate({ revision: null });
        assert.strictEqual(again.status, 409);
        assert.nestedPropertyVal(
          again.json,
          "detail",
          `RCON already exists at revision ${variable.revision}. To replace it, send that revision.`,
        );
        const kept = yield* reveal();
        assert.strictEqual(kept, first);

        yield* answers(generate({ revision: variable.revision, length: 64 }), 200);
        const second = yield* reveal();
        assert.match(second, /^[A-Za-z0-9]{64}$/u);
        assert.notStrictEqual(second.slice(0, 32), first);
        for (const length of [15, 257, 20.5]) {
          yield* answers(generate({ revision: variable.revision + 1, length }), 400);
        }
      }),
    );

    it.effect(
      "lists a recipe's revisions newest first, each PATCH of new YAML adding one",
      withAdmin(function* ({ send, cookie }) {
        const recipe = yield* send
          .post("/v1/recipes", cookie, { slug: "paper", name: "Paper", yaml: recipeYaml("one") })
          .pipe(bodyAs(Catalog.Recipe));
        let revision = recipe.revision;
        for (const yaml of [recipeYaml("two"), recipeYaml("three"), recipeYaml("one")]) {
          const saved = yield* send
            .patch(`/v1/recipes/${recipe.id}`, cookie, { yaml, revision })
            .pipe(bodyAs(Catalog.Recipe));
          revision = saved.revision;
        }
        const page = (query: string) =>
          send
            .get(`/v1/recipes/${recipe.id}/revisions${query}`, cookie)
            .pipe(bodyAs(Catalog.RecipeRevisionList));
        const first = yield* page("?limit=3");
        assert.deepStrictEqual(
          Arr.map(first.revisions, (revision) => revision.number),
          [4, 3, 2],
        );
        assert.isNotNull(first.nextBefore);
        const rest = yield* page(`?limit=3&before=${first.nextBefore}`);
        assert.deepStrictEqual(
          Arr.map(rest.revisions, (revision) => revision.number),
          [1],
        );
        assert.isNull(rest.nextBefore);
        assert.strictEqual(first.revisions[0]?.hash, rest.revisions[0]?.hash);
        const read = (revision: string | undefined) =>
          send
            .get(`/v1/recipes/${recipe.id}/revisions/${revision}`, cookie)
            .pipe(bodyAs(Catalog.RecipeRevisionSnapshot));
        const third = yield* read(first.revisions[1]?.id);
        assert.deepInclude(third.revision, { number: 3, yaml: recipeYaml("three") });
        yield* answers(send.get(`/v1/recipes/rcp_${NOWHERE}/revisions`, cookie), 404);
        yield* answers(send.get(`/v1/recipes/${recipe.id}/revisions/rcv_${NOWHERE}`, cookie), 404);
      }),
    );

    it.effect(
      "finds no membership on a server the mover cannot see, and names none",
      withSeed(function* ({ send, cookie, first, second }) {
        yield* inviteBob(send, cookie, Access.unitScope(second.id), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        const carol = yield* send
          .post("/v1/people", cookie, { username: "carol", password: PASSWORD })
          .pipe(bodyAs(Schema.Struct({ id: Ids.PersonId })));
        const onFirst = yield* send
          .post("/v1/memberships", cookie, {
            personId: carol.id,
            scope: Access.unitScope(first.id),
            roleId: Access.VIEWER_ROLE_ID,
          })
          .pipe(bodyAs(Access.Membership));
        const moved = yield* send.patch(`/v1/memberships/${onFirst.id}`, bob, {
          scope: Access.unitScope(second.id),
        });
        yield* answersProblem(Effect.succeed(moved), 404);
        assert.notInclude(yield* jsonText(moved.json), first.id);
      }),
    );

    it.effect(
      "moves a membership and shares a unit once",
      withSeed(function* ({ send, cookie, first }, { org }) {
        const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
        const moved = yield* send.patch(`/v1/memberships/${membership.id}`, cookie, {
          roleId: Access.OPERATOR_ROLE_ID,
        });
        assert.strictEqual(moved.status, 200);

        const other = yield* send
          .post("/v1/orgs", cookie, { name: "friends", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        const shared = yield* send.post("/v1/shares", cookie, {
          scope: Access.unitScope(first.id),
          receivingOrgId: other.id,
        });
        assert.strictEqual(shared.status, 201);
        const made = yield* as(Access.Share)(shared.json);
        const again = yield* send.post("/v1/shares", cookie, {
          scope: Access.unitScope(first.id),
          receivingOrgId: other.id,
        });
        const toSelf = yield* send.post("/v1/shares", cookie, {
          scope: Access.unitScope(first.id),
          receivingOrgId: org,
        });
        assert.deepStrictEqual([again.status, toSelf.status], [409, 422]);
        const incoming = yield* send
          .get(`/v1/orgs/${other.id}/shares`, cookie)
          .pipe(bodyAs(Access.SharesOverview));
        assert.deepStrictEqual(
          [incoming.outgoing, Arr.map(incoming.incoming, ({ id }) => id)],
          [[], [made.id]],
        );
        const revoked = yield* send.delete(`/v1/shares/${made.id}`, cookie);
        assert.strictEqual(revoked.status, 204);
      }),
    );
  });

  describe("tenancy", () => {
    // Concealment.test.ts walks every `/v1` HttpApi endpoint; the SSE stream is served beside it.
    it.effect(
      "answers another organisation's event scopes exactly like ones that never existed",
      withAdmin(function* ({ send, cookie }, { org: orgA }) {
        const orgB = yield* send
          .post("/v1/orgs", cookie, { name: "beta", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        yield* inviteBob(send, cookie, Access.orgScope(orgB.id), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        const { project, first } = yield* seed(send, cookie, orgA);
        const real: Scopes = { org: orgA, project: project.id, unit: first.id };
        const fake: Scopes = {
          org: `org_${NOWHERE}`,
          project: `prj_${NOWHERE}`,
          unit: `unt_${NOWHERE}`,
        };
        /** What Bob learns from one subscription: its status and whole body, the ids masked. */
        const oracle = (ids: Scopes) =>
          Effect.forEach(
            Object.entries(ids),
            ([kind, id]) =>
              Effect.flatMap(send.get(`/v1/events?scope=${kind}:${id}`, bob), (sent) =>
                Effect.map(
                  answerText(sent.json),
                  (body) => `${kind} ${sent.status} ${Str.replaceAll(id, "<id>")(body)}`,
                ),
              ),
            { concurrency: 1 },
          );

        const seen = yield* oracle(real);
        const unseen = yield* oracle(fake);

        assert.deepStrictEqual(seen, unseen);
        assert.isTrue(
          Arr.every(seen, (line) => Str.includes(" 404 ")(line)),
          Arr.join(seen, "\n"),
        );
      }),
    );

    it.effect(
      "streams nothing of another organisation's creates, updates and deletes",
      withAdmin(function* ({ send, cookie }, { org: orgA }) {
        const orgB = yield* send
          .post("/v1/orgs", cookie, { name: "beta", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        const membership = yield* inviteBob(
          send,
          cookie,
          Access.orgScope(orgB.id),
          Access.OWNER_ROLE_ID,
        );
        const bob = yield* signIn(send, "bob");
        /** Bob's stream on `scope`, past its `: open` frame. */
        const open = (scope: string) =>
          Effect.flatMap(send.get(`/v1/events?scope=${scope}`, bob), (opened) =>
            Effect.tap(watch(opened), (live) => live.next),
          );
        const orgStream = yield* open(`org:${orgB.id}`);
        const meStream = yield* open("me");

        const { project, first, second } = yield* seed(send, cookie, orgA);
        yield* send.patch(`/v1/units/${first.id}`, cookie, {
          name: "renamed",
          revision: first.revision,
        });
        yield* send.post(`/v1/units/${first.id}/variables`, cookie, {
          edits: [{ op: "set", key: "TOKEN", kind: "secret", value: "hunter2", revision: null }],
        });
        yield* TestCatalog.retire(second.id);
        yield* TestCatalog.retire(first.id);
        yield* answers(send.delete(`/v1/projects/${project.id}`, cookie), 204);
        // A project made in org B right after org A's deletes changes Bob's scopes before his
        // streams read org A's queued rights.changed: neither may carry anything of org A's.
        const projectB = yield* send
          .post(`/v1/orgs/${orgB.id}/projects`, cookie, { name: "beta-proj" })
          .pipe(bodyAs(Catalog.Project));
        const orgFrame = yield* orgStream.next;
        yield* send.patch(`/v1/memberships/${membership.id}`, cookie, {
          roleId: Access.OPERATOR_ROLE_ID,
        });
        const meFrame = yield* meStream.next;

        for (const frame of [orgFrame, meFrame]) {
          for (const id of [orgA, project.id, first.id, second.id]) {
            assert.notInclude(frame, id);
          }
        }
        assert.strictEqual(typeOf(orgFrame), "resource.changed");
        assert.include(orgFrame, projectB.id);
        assert.strictEqual(typeOf(meFrame), "capabilities.invalidated");
      }),
    );

    it.effect(
      "invalidates a person's me stream when their node membership or node role changes",
      withAdmin(function* ({ send, cookie }, { org }) {
        const bobMembership = yield* inviteBob(
          send,
          cookie,
          Access.orgScope(org),
          Access.VIEWER_ROLE_ID,
        );
        const bob = yield* signIn(send, "bob");
        const meStream = yield* Effect.flatMap(send.get("/v1/events?scope=me", bob), (opened) =>
          Effect.tap(watch(opened), (live) => live.next),
        );

        const custom = yield* send
          .post("/v1/node/roles", cookie, {
            name: "Node helper",
            permissions: ["members.read"],
          })
          .pipe(bodyAs(Access.Role));

        const granted = yield* send
          .post("/v1/memberships", cookie, {
            personId: bobMembership.person.id,
            scope: Access.NODE_SCOPE,
            roleId: custom.id,
          })
          .pipe(bodyAs(Access.Membership));
        const afterGrant = yield* meStream.next;
        assert.strictEqual(typeOf(afterGrant), "capabilities.invalidated");

        yield* answers(
          send.patch(`/v1/node/roles/${custom.id}`, cookie, {
            name: custom.name,
            permissions: [...custom.permissions, "node.read"],
            revision: custom.revision,
          }),
          200,
        );
        const afterRoleEdit = yield* meStream.next;
        assert.strictEqual(typeOf(afterRoleEdit), "capabilities.invalidated");

        yield* answers(
          send.patch(`/v1/memberships/${granted.id}`, cookie, {
            roleId: Access.NODE_VIEWER_ROLE_ID,
          }),
          200,
        );
        const afterMove = yield* meStream.next;
        assert.strictEqual(typeOf(afterMove), "capabilities.invalidated");

        yield* answers(send.delete(`/v1/memberships/${granted.id}`, cookie), 204);
        const afterRemove = yield* meStream.next;
        assert.strictEqual(typeOf(afterRemove), "capabilities.invalidated");
      }),
    );

    it.effect(
      "tells whoever holds every organisation when a node role changes, and nobody holding fewer",
      withAdmin(function* ({ send, cookie }, { org }) {
        const ops = yield* send
          .post("/v1/node/roles", cookie, {
            name: "Ops",
            permissions: [],
          })
          .pipe(bodyAs(Access.Role));
        // Carol holds Node Viewer, and her token follows Ops: she is not told as a holder of Ops.
        const invite = yield* send
          .post("/v1/invites", cookie, {
            scope: Access.NODE_SCOPE,
            roleId: Access.NODE_VIEWER_ROLE_ID,
          })
          .pipe(bodyAs(Access.InviteCreated));
        yield* send("/v1/invites/accept", {
          method: "POST",
          json: { code: invite.code, username: "carol", password: PASSWORD },
        });
        const carol = yield* signIn(send, "carol");
        yield* answers(
          send.post("/v1/me/tokens", carol, {
            expiresAt: null,
            name: "ops-bot",
            grants: [{ scope: Access.NODE_SCOPE, roleId: ops.id }],
          }),
          201,
        );
        // Bob holds Viewer in one organisation only.
        yield* inviteBob(send, cookie, Access.orgScope(org), Access.VIEWER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        const open = (who: string, scope: string) =>
          Effect.flatMap(send.get(`/v1/events?scope=${scope}`, who), (opened) =>
            Effect.tap(watch(opened), (live) => live.next),
          );
        const carolMe = yield* open(carol, "me");
        const bobOrg = yield* open(bob, `org:${org}`);

        yield* answers(
          send.patch(`/v1/node/roles/${ops.id}`, cookie, {
            name: ops.name,
            permissions: ops.permissions,
            revision: ops.revision,
          }),
          200,
        );
        assert.strictEqual(typeOf(yield* carolMe.next), "capabilities.invalidated");

        // What Bob is told next is the project, not the node role.
        yield* send.post(`/v1/orgs/${org}/projects`, cookie, { name: "after-ops" });
        assert.strictEqual(typeOf(yield* bobOrg.next), "resource.changed");
      }),
    );
  });

  describe("runtime", () => {
    it.effect(
      "streams a unit's state as it starts, matching its snapshot",
      withSeed(function* ({ send, cookie, project, first }) {
        const volume = yield* makeVolume(send, cookie, project.id, "world");
        yield* TestLifecycle.desire(first.id);
        yield* TestLifecycle.mount(first.id, volume.id, "/data");
        const stream = yield* send
          .get(`/v1/events?scope=unit:${first.id}`, cookie)
          .pipe(Effect.flatMap(watch));
        const opened = yield* stream.next;
        assert.strictEqual(opened, ": open");

        yield* answers(send.post(`/v1/units/${first.id}/actions/start`, cookie), 200);
        yield* TestLifecycle.started(first.id);
        let running = false;
        while (!running) {
          const frame = yield* stream.next;
          if (typeOf(frame) !== "unit.state") continue;
          const data = Arr.findFirst(Str.split(frame, "\n"), Str.startsWith("data: "));
          const event = yield* decodeStateFrame(Option.getOrThrow(data).slice(6));
          running = event.data.state === "running";
        }
        const { unit } = yield* send
          .get(`/v1/units/${first.id}`, cookie)
          .pipe(bodyAs(Catalog.UnitSnapshot));
        assert.strictEqual(unit.observedState, "running");
        assert.isNotNull(unit.runtime.startedAt);
      }),
    );

    it.effect(
      "streams volume changes, reads usage, and refuses a cap below usage",
      withSeed(function* ({ send, cookie, project }) {
        const stream = yield* send
          .get(`/v1/events?scope=project:${project.id}`, cookie)
          .pipe(Effect.flatMap(watch));
        const opened = yield* stream.next;
        assert.strictEqual(opened, ": open");

        const world = yield* makeVolume(send, cookie, project.id, "world");
        const changed = yield* stream.next;
        assert.strictEqual(typeOf(changed), "resource.changed");
        assert.include(changed, '"kind":"volume"');
        assert.include(changed, world.id);

        yield* TestLifecycle.holds(world.id, 10 * MiB);
        const usage = yield* send
          .get(`/v1/volumes/${world.id}/usage`, cookie)
          .pipe(bodyAs(Runtime.VolumeUsageSnapshot));
        assert.deepStrictEqual(
          [usage.usage.bytesUsed, usage.usage.capBytes, usage.usage.source],
          [10 * MiB, 64 * MiB, "walk"],
        );
        const below = yield* refused(
          send.patch(`/v1/volumes/${world.id}/cap`, cookie, {
            capBytes: MiB,
            revision: world.revision,
          }),
          409,
        );
        assert.strictEqual(below.code, "cap_below_usage");
      }),
    );

    it.effect(
      "maps managed-file and key-patch conflicts and deletions on the wire",
      withSeed(function* ({ send, cookie, project, first }) {
        const files = `/v1/units/${first.id}/managed-files`;
        const made = yield* send
          .post(files, cookie, { target: "/data/motd.txt", content: "hi" })
          .pipe(bodyAs(Runtime.ManagedFile));
        const script = yield* send
          .patch(`${files}/${made.id}`, cookie, { executable: true, revision: made.revision })
          .pipe(bodyAs(Runtime.ManagedFile));
        assert.deepStrictEqual([script.executable, script.revision], [true, 2]);
        const draft = yield* send
          .post(`${files}/preview`, cookie, { content: "{{ALLOCO_SERVER}}" })
          .pipe(bodyAs(Runtime.ManagedFilePreview));
        assert.deepStrictEqual(draft, { content: first.name, containsSecret: false });
        const typo = yield* refused(
          send.post(`${files}/preview`, cookie, { content: "{{ALLOCO_SERVR}}" }),
          422,
        );
        assert.deepInclude(typo, {
          code: "template_error",
          detail: "{{ALLOCO_SERVR}} is not a variable or built-in.",
        });
        const clash = yield* refused(
          send.post(files, cookie, { target: "/data/motd.txt", content: "" }),
          409,
        );
        assert.strictEqual(clash.code, "managed_file_conflict");
        yield* answers(send.delete(`${files}/${made.id}?revision=${script.revision}`, cookie), 204);
        const none = yield* send.get(files, cookie).pipe(bodyAs(Runtime.ManagedFileList));
        assert.deepStrictEqual(none.files, []);

        const data = yield* makeVolume(send, cookie, project.id, "data");
        yield* TestLifecycle.mount(first.id, data.id, "/data");
        const patches = `/v1/units/${first.id}/key-patches`;
        const target = "/data/server.properties";
        const set = yield* send
          .put(patches, cookie, {
            target,
            format: "properties",
            entries: [{ key: "motd", value: "alloco" }],
            revision: null,
          })
          .pipe(bodyAs(Runtime.KeyPatch));
        const query = `?target=${encodeURIComponent(target)}`;
        yield* answers(send.delete(`${patches}${query}&revision=${set.revision}`, cookie), 204);
        const gone = yield* refused(
          send.delete(`${patches}${query}&revision=${set.revision}`, cookie),
          422,
        );
        assert.strictEqual(gone.code, "key_patch_error");
        // An edit of keys someone removed meanwhile does not bring them back.
        const revived = yield* refused(
          send.put(patches, cookie, {
            target,
            format: "properties",
            entries: [{ key: "motd", value: "x" }],
            revision: set.revision,
          }),
          409,
        );
        assert.strictEqual(revived.code, "key_patch_conflict");
      }),
    );

    it.effect(
      "refuses power actions that cannot run over wait state, disk or budget",
      withSeed(function* ({ send, cookie, project, first, second }, { org }) {
        yield* TestLifecycle.desire(first.id);
        yield* TestLifecycle.desire(second.id);
        const act = (unit: Ids.UnitId, action: string) =>
          send.post(`/v1/units/${unit}/actions/${action}`, cookie);

        yield* answers(act(first.id, "start"), 200);
        const waiting = yield* refused(act(first.id, "cancel-wait"), 409);
        assert.strictEqual(waiting.code, "unit_not_waiting");

        const world = yield* makeVolume(send, cookie, project.id, "world");
        yield* TestLifecycle.mount(second.id, world.id, "/data");
        yield* TestLifecycle.holds(world.id, 70 * MiB);
        const full = yield* refused(act(second.id, "start"), 409);
        assert.strictEqual(full.code, "disk_limit_exceeded");
        assert.include(full.detail, `world holds ${70 * MiB} of ${64 * MiB} bytes`);
        yield* TestLifecycle.holds(world.id, MiB);

        yield* answers(
          send.put(`/v1/orgs/${org}/budget`, cookie, {
            ...ADMIN.budget,
            cpuMillis: 1000,
            revision: yield* revisionAt(send, cookie, `/v1/orgs/${org}`, "organisation"),
          }),
          200,
        );
        const broke = yield* refused(act(second.id, "start"), 409);
        assert.strictEqual(broke.code, "budget_exceeded");
        assert.include(broke.detail, "cpu");
      }),
    );

    it.effect(
      "answers 503 for power while the engine is down, then runs again",
      withSeed(function* ({ send, cookie, first }) {
        yield* TestLifecycle.desire(first.id);
        const otherOrg = yield* send
          .post("/v1/orgs", cookie, { name: "outsider", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        yield* inviteBob(send, cookie, Access.orgScope(otherOrg.id), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        const start = (who = cookie) => send.post(`/v1/units/${first.id}/actions/start`, who);
        const recheck = () => send.post("/v1/node/health/recheck", cookie);

        yield* TestLifecycle.engineDown;
        const offline = yield* answersProblem(start(), 503);
        assert.strictEqual(offline.type, "https://alloco.dev/problems/engine-offline");
        // A caller who cannot see the unit still gets 404, never 503 leaking node state.
        yield* answersProblem(start(bob), 404);
        yield* answersProblem(recheck(), 503);
        yield* answersProblem(send.post(`/v1/units/${first.id}/actions/stop`, cookie), 503);

        yield* TestLifecycle.engineUp;
        yield* answersProblem(start(bob), 404);
        const report = yield* recheck().pipe(bodyAs(Catalog.NodeHealthReport));
        assert.isNotEmpty(report.checks);
        yield* answers(start(), 200);
      }),
    );

    it.effect(
      "answers a retryable 503 for a start while the engine recovers, and still stops",
      withSeed(function* ({ send, cookie, first }) {
        yield* TestLifecycle.desire(first.id);
        const act = (verb: string) => send.post(`/v1/units/${first.id}/actions/${verb}`, cookie);
        yield* answers(act("start"), 200);
        const phase = yield* EnginePhase;
        yield* phase.tell("answered");
        const refused = yield* act("start");
        const recovering = yield* answersProblem(Effect.succeed(refused), 503);
        assert.strictEqual(recovering.type, "https://alloco.dev/problems/unavailable");
        assert.deepInclude(refused.json, {
          service: "engine",
          detail:
            "The engine is back, and alloco is still recording its volumes again. Try again in a moment.",
        });
        yield* answers(act("stop"), 200);
        yield* phase.tell("recovered");
        yield* answers(act("start"), 200);
      }),
    );

    it.effect(
      "refuses a retry, a start anyway, a create and an edit while the engine recovers",
      withSeed(
        function* ({ send, cookie, project, first }, { admin }) {
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, volume.id);
          const [[operationId] = []] = yield* select`SELECT id FROM operation LIMIT 1`;
          yield* (yield* EnginePhase).tell("answered");
          const calls = [
            send.post(`/v1/operations/${String(operationId)}/recover`, cookie, {
              decision: "retry",
            }),
            send.post(`/v1/units/${first.id}/actions/cancel-wait`, cookie),
            send.post(`/v1/projects/${project.id}/units`, cookie, {
              name: "recovering",
              kind: "app",
              process: { image: "registry.example/paper@sha256:abc", user: { uid: 1, gid: 1 } },
            }),
            send.patch(`/v1/units/${first.id}`, cookie, {
              revision: first.revision,
              limits: { cpuMillis: 500, memoryMiB: 256, pidsLimit: 128 },
            }),
          ];
          for (const call of calls) {
            const refused = yield* answersProblem(call, 503);
            assert.strictEqual(refused.type, "https://alloco.dev/problems/unavailable");
          }
          const abandon = send.post(`/v1/operations/${String(operationId)}/recover`, cookie, {
            decision: "abandon",
          });
          const settled = yield* answersProblem(abandon, 409);
          assert.strictEqual(settled.type, "https://alloco.dev/problems/conflict");
        },
        { helpers: () => Effect.succeed({ exitCode: 0, logs: "" }) },
      ),
    );

    it.effect(
      "answers 503 before an engine operation takes a lock while the engine is down",
      withSeed(
        function* ({ send, cookie, project, first }, { admin }) {
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, volume.id);
          yield* TestLifecycle.mount(first.id, volume.id, "/data");
          const backup = yield* TestLifecycle.backedUp(volume.id);
          const calls = (who: string) => [
            send.post(`/v1/volumes/${volume.id}/backups`, who),
            send.post(`/v1/backups/${backup}/restore`, who, {}),
            send.post(`/v1/units/${first.id}/actions/update`, who),
            send.delete(`/v1/units/${first.id}`, who),
            send.post(`/v1/projects/${project.id}/builds`, who, {
              repository: "https://github.com/acme/app",
              ref: "main",
            }),
            send.post(`/v1/units/${first.id}/files/rename`, who, {
              from: "/data/a",
              to: "/data/b",
            }),
            send.post(`/v1/units/${first.id}/files/delete`, who, { path: "/data/a" }),
          ];
          const journaled = select`
              SELECT (SELECT count(*) FROM operation), (SELECT count(*) FROM operation_lock)
            `;
          const before = yield* journaled;

          const otherOrg = yield* send
            .post("/v1/orgs", cookie, { name: "outsider", budget: ADMIN.budget })
            .pipe(bodyAs(Access.Organisation));
          yield* inviteBob(send, cookie, Access.orgScope(otherOrg.id), Access.OWNER_ROLE_ID);
          const bob = yield* signIn(send, "bob");

          yield* TestLifecycle.engineDown;
          for (const call of calls(cookie)) {
            const offline = yield* answersProblem(call, 503);
            assert.strictEqual(offline.type, "https://alloco.dev/problems/engine-offline");
          }
          // A caller who cannot see the target still gets 404, never 503 leaking node state.
          for (const call of calls(bob)) yield* answersProblem(call, 404);
          const after = yield* journaled;
          assert.deepStrictEqual(after, before, "nothing was journaled or locked");

          yield* TestLifecycle.engineUp;
          const [backUp = Effect.die("no call")] = calls(cookie);
          yield* answers(backUp, 202);
        },
        { helpers: () => Effect.succeed({ exitCode: 0, logs: "" }) },
      ),
    );

    it.effect(
      "answers 503 to a create or edit that runs an operation while the engine is down",
      withSeed(function* ({ send, cookie, project, first }) {
        const calls = [
          send.post(`/v1/projects/${project.id}/units`, cookie, {
            name: "offline",
            kind: "app",
            process: { image: "registry.example/paper@sha256:abc", user: { uid: 1, gid: 1 } },
          }),
          send.patch(`/v1/units/${first.id}`, cookie, {
            revision: first.revision,
            limits: { cpuMillis: 500, memoryMiB: 256, pidsLimit: 128 },
          }),
        ];
        const journaled = select`
            SELECT (SELECT count(*) FROM operation), (SELECT count(*) FROM unit),
              (SELECT revision FROM unit WHERE id = ${first.id})
          `;
        const before = yield* journaled;
        yield* TestLifecycle.engineDown;
        for (const call of calls) {
          const offline = yield* answersProblem(call, 503);
          assert.strictEqual(offline.type, "https://alloco.dev/problems/engine-offline");
        }
        const after = yield* journaled;
        assert.deepStrictEqual(after, before, "nothing was written, journaled or locked");
        // An edit the engine plays no part in still saves.
        yield* answers(
          send.patch(`/v1/units/${first.id}`, cookie, {
            name: "renamed",
            revision: first.revision,
          }),
          200,
        );
      }),
    );

    it.effect(
      "refuses power and cancel-wait replays after a caller loses visibility",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        const second = yield* send
          .post(`/v1/projects/${project.id}/units`, cookie, {
            name: "after-first",
            kind: "game",
            startsAfter: [first.id],
          })
          .pipe(asUnit);
        yield* TestLifecycle.desire(first.id);
        yield* TestLifecycle.desire(second.id);
        const membership = yield* inviteBob(
          send,
          cookie,
          Access.orgScope(org),
          Access.OPERATOR_ROLE_ID,
        );
        const bob = yield* signIn(send, "bob");

        // Bob starts and stops `first`, and cancels a wait on `second`.
        yield* answers(send.post(`/v1/units/${first.id}/actions/start`, bob), 200);
        yield* answers(send.post(`/v1/units/${first.id}/actions/stop`, bob), 200);
        yield* answers(send.post(`/v1/units/${second.id}/actions/start`, bob), 200);
        yield* TestLifecycle.unitIs(second.id, (unit) => unit.state === "waiting");
        yield* answers(send.post(`/v1/units/${second.id}/actions/cancel-wait`, bob), 200);

        // Revoke Bob's membership: no call may leak state.
        yield* answers(send.delete(`/v1/memberships/${membership.id}`, cookie), 204);
        yield* answersProblem(send.post(`/v1/units/${first.id}/actions/stop`, bob), 404);
        yield* answersProblem(send.post(`/v1/units/${second.id}/actions/cancel-wait`, bob), 404);
      }),
    );

    it.effect(
      "reads and recovers an operation only for whoever holds its rights",
      withSeed(function* ({ send, cookie, first }, { admin, org }) {
        yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        const operation = yield* TestLifecycle.stuckOperation(admin, first.id);
        const path = `/v1/operations/${operation}`;

        const seen = yield* send.get(path, bob).pipe(bodyAs(Runtime.OperationSnapshot));
        assert.deepStrictEqual(
          [seen.operation.state, Arr.map(seen.operation.steps, (step) => step.state)],
          ["needs_attention", ["needs_attention"]],
        );
        const recover = (who: string) => send.post(`${path}/recover`, who, { decision: "abandon" });
        yield* answersProblem(recover(bob), 403);
        const recovered = yield* recover(cookie).pipe(bodyAs(Runtime.Operation));
        assert.strictEqual(recovered.state, "cancelled");
        const done = yield* refused(
          send.post(`${path}/recover`, cookie, { decision: "retry" }),
          409,
        );
        assert.strictEqual(done.code, "operation_not_recoverable");
      }),
    );

    it.effect(
      "reads metrics where power.read reaches, and rechecks the node as its admin only",
      withSeed(function* ({ send, cookie, first }, { org }) {
        const metrics = yield* send
          .get(`/v1/units/${first.id}/metrics`, cookie)
          .pipe(bodyAs(Runtime.UnitMetricsSnapshot));
        assert.deepStrictEqual(metrics.metrics, { unitId: first.id, samples: [], rollups: [] });

        const sibling = yield* send
          .post(`/v1/orgs/${org}/projects`, cookie, { name: "sibling" })
          .pipe(bodyAs(Catalog.Project));
        const own = yield* send
          .post(`/v1/projects/${sibling.id}/units`, cookie, { name: "own", kind: "game" })
          .pipe(asUnit);
        yield* inviteBob(send, cookie, Access.projectScope(sibling.id));
        const bob = yield* signIn(send, "bob");
        yield* answers(send.get(`/v1/units/${own.id}/metrics`, bob), 200);
        // Every member reads power where they hold anything; elsewhere the unit is not there.
        yield* answersProblem(send.get(`/v1/units/${first.id}/metrics`, bob), 404);

        const recheck = (who: string) => send.post("/v1/node/health/recheck", who);
        const report = yield* recheck(cookie).pipe(bodyAs(Catalog.NodeHealthReport));
        assert.isNotEmpty(report.checks);
        yield* answersProblem(recheck(bob), 403);
        const owners = yield* send
          .post("/v1/orgs", cookie, { name: "owners", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        const invite = yield* send
          .post("/v1/invites", cookie, {
            scope: Access.orgScope(owners.id),
            roleId: Access.OWNER_ROLE_ID,
          })
          .pipe(bodyAs(Access.InviteCreated));
        yield* send("/v1/invites/accept", {
          method: "POST",
          json: { code: invite.code, username: "olive", password: PASSWORD },
        });
        const olive = yield* signIn(send, "olive");
        yield* answersProblem(recheck(olive), 403);
      }),
    );
  });

  describe("events", () => {
    it.effect(
      "streams a project's operations only to callers who read its configuration",
      withSeed(function* ({ send, cookie, project, first }) {
        yield* inviteBob(send, cookie, Access.unitScope(first.id), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        const path = `/v1/events?scope=project:${project.id}`;
        const opened = (as: string) =>
          Effect.flatMap(send.get(path, as), (sent) =>
            Effect.tap(watch(sent), (live) => live.next),
          );
        const theirs = yield* opened(bob);
        const ours = yield* opened(cookie);
        const operation = yield* Ids.make("op");
        const commits = yield* CommitCoordinator;
        const now = yield* Clock.currentTimeMillis;
        yield* commits.commit(
          Effect.succeed({
            result: undefined,
            events: [
              {
                type: "operation.changed",
                at: DateTime.makeUnsafe(now),
                scope: Access.projectScope(project.id),
                resourceId: operation,
                revision: null,
                data: { state: "running", currentStep: null, steps: [] },
              } satisfies Events.EventDraft,
              resourceChanged({
                scope: Access.unitScope(first.id),
                resourceId: first.id,
                revision: first.revision,
                kind: "unit",
                now,
              }),
            ],
          }),
        );
        const toBob = yield* theirs.next;
        const toAdmin = yield* ours.next;
        assert.strictEqual(typeOf(toBob), "resource.changed", "the unit he holds, not the op");
        assert.notInclude(toBob, operation);
        assert.strictEqual(typeOf(toAdmin), "operation.changed");
        assert.include(toAdmin, operation);
      }),
    );

    it.effect(
      "brings builds, variable changes and history only to whoever reads them over REST",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        yield* inviteBob(send, cookie, Access.unitScope(first.id), Access.VIEWER_ROLE_ID);
        const reader = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, { name: "Reader", permissions: ["settings.read"] })
          .pipe(bodyAs(Access.Role));
        const cids = yield* inviteBob(send, cookie, Access.orgScope(org), reader.id, "cid");
        const bob = yield* signIn(send, "bob");
        const cid = yield* signIn(send, "cid");
        const open = (who: string, scope: string) =>
          Effect.flatMap(send.get(`/v1/events?scope=${scope}`, who), (opened) =>
            Effect.tap(watch(opened), (live) => live.next),
          );
        const onProject = `project:${project.id}`;
        const streams = {
          bobProject: yield* open(bob, onProject),
          bobOrg: yield* open(bob, `org:${org}`),
          cidOrg: yield* open(cid, `org:${org}`),
          adminProject: yield* open(cookie, onProject),
        };

        const build = Ids.BuildId.make(`bld_${NOWHERE}`);
        const entry = Ids.HistoryEntryId.make(`aud_${NOWHERE}`);
        yield* publish(
          resourceChanged({
            scope: onProject,
            resourceId: build,
            revision: null,
            kind: "build",
            now: 0,
          }),
          resourceChanged({
            scope: onProject,
            resourceId: project.id,
            revision: null,
            kind: "variables",
            now: 0,
          }),
          {
            type: "history.appended",
            at: DateTime.makeUnsafe(0),
            scope: onProject,
            resourceId: entry,
            revision: null,
            data: { entryId: entry },
          },
        );
        // Filed on the organisation: a project made, and a grant only a member lister reads.
        yield* send.post(`/v1/orgs/${org}/projects`, cookie, { name: "later" });
        yield* send.post("/v1/memberships", cookie, {
          personId: cids.person.id,
          scope: onProject,
          roleId: Access.VIEWER_ROLE_ID,
        });
        const { entries } = yield* send
          .get(`/v1/history?scope=org:${org}&category=access`, cookie)
          .pipe(bodyAs(History.HistoryPage));
        const granted = entries[0]?.id ?? assert.fail("the grant is in history");
        const sentinel = Ids.UnitId.make(first.id);
        yield* publish(
          resourceChanged({
            scope: Access.unitScope(sentinel),
            resourceId: sentinel,
            revision: null,
            kind: "unit",
            now: 0,
          }),
        );
        const heard = (frames: ReadonlyArray<string>) =>
          Arr.flatMap(frames, (frame) => {
            const kind = /"kind":"(build|variables)"/u.exec(frame)?.[1];
            if (typeOf(frame) === "history.appended") {
              return [
                frame.includes(entry)
                  ? "project history"
                  : frame.includes(granted)
                    ? "grant"
                    : "org history",
              ];
            }
            return kind === undefined ? [] : [kind];
          });
        const told = {
          bobProject: heard(yield* framesUntil(streams.bobProject, `"resourceId":"${sentinel}"`)),
          bobOrg: heard(yield* framesUntil(streams.bobOrg, `"resourceId":"${sentinel}"`)),
          cidOrg: heard(yield* framesUntil(streams.cidOrg, `"resourceId":"${sentinel}"`)),
          adminProject: heard(
            yield* framesUntil(streams.adminProject, `"resourceId":"${sentinel}"`),
          ),
        };
        assert.deepStrictEqual(told, {
          bobProject: [],
          bobOrg: [],
          cidOrg: ["build", "variables", "project history", "org history"],
          adminProject: ["build", "variables", "project history"],
        });
      }),
    );

    it.effect(
      "brings to a me stream only what the REST reads give its credential",
      withSeed(function* ({ send, cookie, first }) {
        const other = yield* elsewhere(send, cookie);
        const owner = Access.OWNER_ROLE_ID;
        const bobs = yield* inviteBob(send, cookie, Access.orgScope(other.org.id), owner);
        const bobId = bobs.person.id;
        yield* send.post("/v1/memberships", cookie, {
          personId: bobId,
          scope: Access.unitScope(first.id),
          roleId: owner,
        });
        const bob = yield* signIn(send, "bob");
        const mint = (name: string) =>
          send
            .post("/v1/me/tokens", bob, {
              expiresAt: null,
              name,
              grants: [{ scope: Access.orgScope(other.org.id), roleId: Access.VIEWER_ROLE_ID }],
            })
            .pipe(bodyAs(Created));
        const narrow = yield* mint("narrow");
        const sibling = yield* mint("sibling");
        const open = (
          request: { readonly cookie: string } | { readonly bearer: string },
          after = "",
        ) =>
          Effect.flatMap(send(`/v1/events?scope=me${after}`, request), (opened) =>
            Effect.tap(watch(opened), (live) => live.next),
          );

        // A token narrowed to elsewhere: its own alert and elsewhere's server, nothing else.
        const asToken = yield* open({ bearer: narrow.secret });
        const own = yield* expiring(bobId, narrow.token.id);
        yield* startFailed(bobId, first.id);
        yield* pinsOf(bobId);
        const theirs = yield* expiring(bobId, sibling.token.id);
        yield* startFailed(bobId, other.unit.id);
        const told = yield* framesUntil(asToken, `"resourceId":"${other.unit.id}"`);
        assert.deepStrictEqual(
          Arr.map(told, typeOf),
          ["alert.changed", "unit.start.failed"],
          "its own alert, and a server it reads",
        );
        assert.include(told[0], own);
        assert.notInclude(Arr.join(told, ""), theirs);
        // Replayed after its own alert, the same.
        const cursor = Str.split(told[0] ?? "", "\n")[0]?.slice("id: ".length) ?? "";
        const replayed = yield* open({ bearer: narrow.secret }, `&after=${cursor}`);
        const again = yield* framesUntil(replayed, `"resourceId":"${other.unit.id}"`);
        assert.deepStrictEqual(Arr.map(again, typeOf), ["unit.start.failed"]);

        // Bob himself, signed in, until his server is taken from him.
        const asBob = yield* open({ cookie: bob });
        const membership = yield* send
          .get(`/v1/memberships?scope=${Access.unitScope(first.id)}`, cookie)
          .pipe(bodyAs(Access.MembershipList));
        const held = Arr.findFirst(membership.memberships, (each) => each.person.id === bobId);
        if (Option.isNone(held)) return assert.fail("bob holds the first server");
        yield* answers(send.delete(`/v1/memberships/${held.value.id}`, cookie), 204);
        yield* startFailed(bobId, first.id);
        yield* pinsOf(bobId);
        const removed = yield* framesUntil(asBob, '"kind":"pins"');
        assert.notInclude(Arr.join(removed, ""), "unit.start.failed", "a server he reads no more");

        // The admin seeing the node as Bob: his pins, as `/v1/me/pins` gives, not his alerts.
        yield* answers(send.post(`/v1/people/${bobId}/view`, cookie), 204);
        const viewing = yield* open({ cookie });
        yield* expiring(bobId, sibling.token.id);
        yield* pinsOf(bobId);
        const seen = yield* framesUntil(viewing, '"kind":"pins"');
        assert.notInclude(Arr.join(seen, ""), "alert.changed", "his own alerts are his");
      }),
    );

    it.effect(
      "authorizes before replay: 401 without a credential, 403/404 for unseen scopes",
      withAdmin(function* ({ send, cookie }, { admin: _admin, org }) {
        yield* answersProblem(send(`/v1/events?scope=org:${org}`), 401);
        yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        yield* answersProblem(send.get("/v1/events?scope=node", bob), 403);
        yield* answersProblem(send.get(`/v1/events?scope=org:org_${NOWHERE}`, bob), 404);
        yield* answersProblem(send.get("/v1/events?scope=nonsense", bob), 400);
        const bus = yield* EventBus;
        const before = yield* bus.subscriberCount;
        yield* answers(send("/v1/events?scope=me", { method: "HEAD", cookie: bob }), 200);
        const count = yield* bus.subscriberCount;
        assert.strictEqual(count, before, "a HEAD request leaves no subscription behind");
        const open = yield* send.get(`/v1/events?scope=org:${org}`, bob);
        assert.strictEqual(open.status, 200);
        assert.strictEqual(open.headers["content-type"], "text/event-stream");
        const frames = yield* take(open, 1);
        assert.deepStrictEqual(frames, [": open"]);
      }),
    );

    it.effect(
      "advances snapshot cursors on catalog creates/updates and adopts new children live",
      withAdmin(function* ({ send, cookie }, { org }) {
        const orgStream = yield* send.get(`/v1/events?scope=org:${org}`, cookie);
        const live = yield* watch(orgStream);
        const openedFrame = yield* live.next;
        assert.strictEqual(openedFrame, ": open");

        const project = yield* send
          .post(`/v1/orgs/${org}/projects`, cookie, PROJECT)
          .pipe(bodyAs(Catalog.Project));
        const createdProjectFrame = yield* live.next;
        assert.strictEqual(typeOf(createdProjectFrame), "resource.changed");
        assert.include(createdProjectFrame, project.id);
        // The organisation's History records the project's creation in the same commit.
        const createdProjectEntryFrame = yield* live.next;
        assert.strictEqual(typeOf(createdProjectEntryFrame), "history.appended");

        const before = yield* send
          .get(`/v1/projects/${project.id}/units`, cookie)
          .pipe(bodyAs(Catalog.UnitList));
        const unit = yield* send
          .post(`/v1/projects/${project.id}/units`, cookie, { name: "lobby", kind: "game" })
          .pipe(asUnit);
        const after = yield* send
          .get(`/v1/projects/${project.id}/units`, cookie)
          .pipe(bodyAs(Catalog.UnitList));
        assert.notStrictEqual(before.cursor, after.cursor);

        const createdUnitFrame = yield* live.next;
        assert.strictEqual(typeOf(createdUnitFrame), "resource.changed");
        assert.include(createdUnitFrame, unit.id);
        // The server's History records its creation in the same commit.
        const createdEntryFrame = yield* live.next;
        assert.strictEqual(typeOf(createdEntryFrame), "history.appended");

        yield* send.patch(`/v1/units/${unit.id}`, cookie, { name: "hub", revision: 1 });
        const updatedUnitFrame = yield* live.next;
        assert.strictEqual(typeOf(updatedUnitFrame), "resource.changed");
        assert.include(updatedUnitFrame, unit.id);

        // Replaying from the snapshot before unit creation recovers the created & updated events.
        const replayedSent = yield* send.get(
          `/v1/events?scope=project:${project.id}&after=${before.cursor}`,
          cookie,
        );
        const replayed = yield* take(replayedSent, 4);
        assert.deepStrictEqual(Arr.map(replayed, typeOf), [
          ": open",
          "resource.changed",
          "history.appended",
          "resource.changed",
        ]);
        assert.include(replayed[1], unit.id);
      }),
    );

    it.effect(
      "gives what an open stream does its own traces, so the request's stops growing",
      withAdmin(function* ({ send, cookie }, { org }) {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        yield* Effect.gen(function* () {
          const opened = yield* send.get(`/v1/events?scope=org:${org}`, cookie);
          // The harness pulls the body under its reader's span, where a server pulls it under the request's.
          const live = yield* watch(opened).pipe(Effect.withSpan("reader", { root: true }));
          const openedFrame = yield* live.next;
          assert.strictEqual(openedFrame, ": open");
          const reader = spans.find((span) => span.name === "reader");
          assert.isDefined(reader);
          const before = spans.length;

          // Adopting the new project, then a rights change: both recheck standing in the database.
          yield* send.post(`/v1/orgs/${org}/projects`, cookie, PROJECT);
          const created = yield* live.next;
          assert.strictEqual(typeOf(created), "resource.changed");
          const entry = yield* live.next;
          assert.strictEqual(typeOf(entry), "history.appended");
          yield* inviteBob(send, cookie, Access.orgScope(org));
          while (!spans.some((span) => span.name === "EventsStream.settle")) yield* live.next;

          const added = spans.slice(before);
          assert.deepStrictEqual(
            added.filter((span) => span.traceId === reader.traceId).map((span) => span.name),
            [],
          );
          assert.isTrue(added.some((span) => span.name === "EventsStream.adoptChild"));
        }).pipe(Effect.withTracer(tracer));
      }),
    );

    it.effect(
      "never leaks another organisation's resourceId on capabilities.invalidated",
      withAdmin(function* ({ send, cookie }, { org }) {
        const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        const bobMe = yield* send.get("/v1/me", bob).pipe(bodyAs(Access.Me));
        const otherOrg = yield* send
          .post("/v1/orgs", cookie, { name: "other", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        const hiddenProject = yield* send
          .post(`/v1/orgs/${otherOrg.id}/projects`, cookie, { name: "secret-project" })
          .pipe(bodyAs(Catalog.Project));

        const bobStream = yield* send.get("/v1/events?scope=me", bob);
        const live = yield* watch(bobStream);
        const openedFrame = yield* live.next;
        assert.strictEqual(openedFrame, ": open");

        // Another organisation's rights change is none of Bob's business: not even its timing.
        yield* answers(send.delete(`/v1/projects/${hiddenProject.id}`, cookie), 204);
        // Bob's own rights change is the next thing his stream says.
        yield* send.patch(`/v1/memberships/${membership.id}`, cookie, {
          roleId: Access.OPERATOR_ROLE_ID,
        });
        const invalidated = yield* live.next;
        assert.strictEqual(typeOf(invalidated), "capabilities.invalidated");
        assert.include(invalidated, bobMe.person.id);
        assert.notInclude(invalidated, hiddenProject.id);
        assert.notInclude(invalidated, otherOrg.id);
      }),
    );

    it.effect(
      "lets a power-only role see its servers and stream them without reading config",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        const role = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, {
            name: "Switcher",
            permissions: ["power.control", "power.update"],
          })
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
        const bob = yield* signIn(send, "bob");

        const listed = yield* send
          .get(`/v1/projects/${project.id}/units`, bob)
          .pipe(bodyAs(Catalog.UnitList));
        assert.deepStrictEqual(
          Arr.map(listed.units, (unit) => unit.name),
          ["first", "second"],
        );
        yield* answers(send.get(`/v1/units/${first.id}`, bob), 200);
        yield* answersProblem(send.get(`/v1/units/${first.id}/variables`, bob), 403);
        for (const scope of [`unit:${first.id}`, `project:${project.id}`]) {
          yield* answers(send(`/v1/events?scope=${scope}`, { method: "HEAD", cookie: bob }), 200);
        }
      }),
    );

    it.effect(
      "never tells a one-project member about a sibling project's deletion",
      withSeed(function* ({ send, cookie, project: visible }, { org }) {
        const hidden = yield* send
          .post(`/v1/orgs/${org}/projects`, cookie, { name: "hidden" })
          .pipe(bodyAs(Catalog.Project));
        yield* inviteBob(send, cookie, Access.projectScope(visible.id));
        const bob = yield* signIn(send, "bob");
        const opened = yield* send.get(`/v1/events?scope=org:${org}`, bob);
        assert.strictEqual(opened.status, 200);
        const live = yield* watch(opened);
        const openedFrame = yield* live.next;
        assert.strictEqual(openedFrame, ": open");

        yield* answers(send.delete(`/v1/projects/${hidden.id}`, cookie), 204);
        yield* send.patch(`/v1/projects/${visible.id}`, cookie, {
          name: "renamed",
          revision: visible.revision,
        });
        const seen: Array<string> = [];
        while (seen.length === 0 || typeOf(seen[seen.length - 1] ?? "") !== "resource.changed") {
          const next = yield* live.next;
          seen.push(next);
        }
        assert.notInclude(Arr.join(seen, "\n"), hidden.id);
        assert.notInclude(Arr.map(seen, typeOf), "resource.deleted");
        assert.include(seen[seen.length - 1], visible.id);
      }),
    );

    it.effect(
      "replays from the snapshot cursor, and a nonempty Last-Event-ID wins over ?after=",
      withSeed(function* ({ send, cookie, project, first, second }) {
        const snapshot = yield* send
          .get(`/v1/projects/${project.id}/units`, cookie)
          .pipe(bodyAs(Catalog.UnitList));
        yield* TestCatalog.retire(first.id);
        yield* TestCatalog.retire(second.id);
        const path = `/v1/events?scope=project:${project.id}&after=${snapshot.cursor}`;

        const replaySent = yield* send(path, { cookie, headers: { "last-event-id": "" } });
        const replay = yield* take(replaySent, 5);
        assert.deepStrictEqual(Arr.map(replay, typeOf), [
          ": open",
          "capabilities.invalidated",
          "resource.deleted",
          "capabilities.invalidated",
          "resource.deleted",
        ]);
        const ids = Arr.map(replay.slice(1), idOf);
        assert.isTrue(Arr.every(ids, isCursor));
        assert.include(replay[2], first.id);

        const resumedSent = yield* send(path, {
          cookie,
          headers: { "last-event-id": ids[1] ?? "" },
        });
        const resumed = yield* take(resumedSent, 3);
        assert.deepStrictEqual(Arr.map(resumed, typeOf), [
          ": open",
          "capabilities.invalidated",
          "resource.deleted",
        ]);
        assert.include(resumed[2], second.id);

        const foreignSent = yield* send.get(
          `/v1/events?scope=project:${project.id}&after=zzz:1`,
          cookie,
        );
        const foreign = yield* take(foreignSent, 2);
        assert.strictEqual(typeOf(foreign[1] ?? ""), "reset");
        assert.include(foreign[1], "boot_epoch_mismatch");
      }),
    );

    it.effect.each([
      ["the reader loses access before consuming them", undefined],
      ["the revocation overflows the reader's queue", { ring: { subscriberBuffer: 1 } }],
    ] as const)("withholds queued events when %s", ([, options]) =>
      withSeed(function* ({ send, cookie, project }, { org }) {
        const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        const opened = yield* send.get(`/v1/events?scope=org:${org}`, bob);
        yield* answers(
          send.patch(`/v1/projects/${project.id}`, cookie, {
            name: "queued",
            revision: project.revision,
          }),
          200,
        );
        yield* answers(send.delete(`/v1/memberships/${membership.id}`, cookie), 204);
        const seen = yield* rest(opened);
        assert.deepStrictEqual(seen, [": open"]);
        yield* answersProblem(send.get(`/v1/events?scope=org:${org}&after=previous:1`, bob), 404);
      }, options)(),
    );

    it.effect(
      "filters buffered backup events by the reader's reduced rights",
      withSeed(function* ({ send, cookie, project }, { org }) {
        const restricted = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, {
            name: "Power reader",
            permissions: [],
          })
          .pipe(bodyAs(Access.Role));
        const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        const opened = yield* send.get(`/v1/events?scope=org:${org}`, bob);
        const backup = yield* Ids.make("bak");
        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          Effect.succeed({
            result: undefined,
            events: [
              {
                type: "backup.changed" as const,
                at: DateTime.makeUnsafe(0),
                scope: Access.projectScope(project.id),
                resourceId: backup,
                revision: null,
                data: { state: "done" as const, sizeBytes: 10 },
              },
            ],
          }),
        );
        yield* answers(
          send.patch(`/v1/memberships/${membership.id}`, cookie, { roleId: restricted.id }),
          200,
        );
        const seen = yield* take(opened, 2);
        assert.deepStrictEqual(Arr.map(seen, typeOf), [": open", "capabilities.invalidated"]);
        assert.notInclude(Arr.join(seen, "\n"), backup);
      }),
    );

    it.effect(
      "tells the reader on scope=me when their last membership goes",
      withAdmin(function* ({ send, cookie }, { org }) {
        const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        const me = yield* send.get("/v1/me", bob).pipe(bodyAs(Access.Me));
        const opened = yield* send.get("/v1/events?scope=me", bob);
        assert.strictEqual(opened.status, 200);
        yield* answers(send.delete(`/v1/memberships/${membership.id}`, cookie), 204);
        const live = yield* watch(opened);
        const openedFrame = yield* live.next;
        assert.strictEqual(openedFrame, ": open");
        yield* TestClock.adjust("15 seconds");
        const next = yield* live.next;
        assert.strictEqual(typeOf(next), "capabilities.invalidated");
        assert.include(next, `person:${me.person.id}`);
        assert.isTrue(isCursor(idOf(next) ?? ""));
      }),
    );

    it.effect(
      "still tells a deleted project to a member who keeps another one",
      withAdmin(function* ({ send, cookie }, { org }) {
        const makeProject = (name: string) =>
          send.post(`/v1/orgs/${org}/projects`, cookie, { name }).pipe(bodyAs(Catalog.Project));
        const deleted = yield* makeProject("deleted");
        const retained = yield* makeProject("retained");
        const member = yield* inviteBob(send, cookie, Access.projectScope(deleted.id));
        const bob = yield* signIn(send, "bob");
        yield* answers(
          send.post("/v1/memberships", cookie, {
            personId: member.person.id,
            scope: Access.projectScope(retained.id),
            roleId: Access.VIEWER_ROLE_ID,
          }),
          201,
        );
        const opened = yield* send.get(`/v1/events?scope=org:${org}`, bob);
        assert.strictEqual(opened.status, 200);
        yield* answers(send.delete(`/v1/projects/${deleted.id}`, cookie), 204);
        yield* answers(
          send.patch(`/v1/projects/${retained.id}`, cookie, {
            name: "marker",
            revision: retained.revision,
          }),
          200,
        );
        const live = yield* watch(opened);
        const openedFrame = yield* live.next;
        assert.strictEqual(openedFrame, ": open");
        const seen: Array<string> = [];
        while (!(seen.at(-1)?.includes(retained.id) ?? false)) {
          const next = yield* live.next;
          seen.push(next);
        }
        // The deletion's History is the organisation's, which `/v1/history` shows a reader of it.
        assert.deepStrictEqual(Arr.map(seen, typeOf), [
          "capabilities.invalidated",
          "resource.deleted",
          "resource.changed",
        ]);
        assert.include(seen[1], deleted.id);
      }),
    );

    it.effect(
      "withholds events framed before a revocation the paused reader has not pulled",
      withSeed(function* ({ send, cookie, project }, { org }) {
        const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        const opened = yield* send.get(`/v1/events?scope=org:${org}`, bob);
        const pull = yield* Stream.toPull(framesOf(opened));
        const openedFrames = yield* pull;
        assert.deepStrictEqual(openedFrames, [": open"]);
        yield* quiesced(
          answers(
            send.patch(`/v1/projects/${project.id}`, cookie, {
              name: "framed",
              revision: project.revision,
            }),
            200,
          ),
        );
        yield* answers(send.delete(`/v1/memberships/${membership.id}`, cookie), 204);
        const seen = yield* restOf(pull);
        assert.deepStrictEqual(seen, []);
      }),
    );

    it.effect(
      "withholds queued events while a durable revocation awaits publication",
      withSeed(function* ({ send, cookie, project }, { org }) {
        const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        const opened = yield* send.get(`/v1/events?scope=org:${org}`, bob);
        const pull = yield* Stream.toPull(framesOf(opened));
        const openedFrames = yield* pull;
        assert.deepStrictEqual(openedFrames, [": open"]);
        yield* answers(
          send.patch(`/v1/projects/${project.id}`, cookie, {
            name: "buffered",
            revision: project.revision,
          }),
          200,
        );
        const removal = yield* removeHeld(membership, Access.orgScope(org));
        const rest = yield* quiesced(pull.pipe(restOf, Effect.forkScoped));
        yield* removal.publish;
        const seen = yield* Fiber.join(rest);
        assert.deepStrictEqual(seen, []);
      }),
    );

    it.effect("rechecks again when a revocation lands during the standing read", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const paused = yield* pausedReads;
          const { send } = yield* harnessWithAuthorizer(paused.layer);
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          const opened = yield* send.get(`/v1/events?scope=org:${org}`, bob);
          const pull = yield* Stream.toPull(framesOf(opened));
          const openedFrames = yield* pull;
          assert.deepStrictEqual(openedFrames, [": open"]);
          yield* paused.arm(membership.person.id);
          yield* answers(
            send.patch(`/v1/projects/${project.id}`, cookie, {
              name: "read-under-old-rights",
              revision: project.revision,
            }),
            200,
          );
          yield* answers(
            send.patch(`/v1/memberships/${membership.id}`, cookie, {
              roleId: Access.OPERATOR_ROLE_ID,
            }),
            200,
          );
          const rest = yield* pull.pipe(restOf, Effect.forkScoped);
          yield* paused.reached;
          const removal = yield* removeHeld(membership, Access.orgScope(org));
          yield* quiesced(paused.release);
          yield* removal.publish;
          const seen = yield* Fiber.join(rest);
          assert.deepStrictEqual(seen, []);
        }),
      ),
    );

    it.effect("resets rather than replaying without end while rights keep changing", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const paused = yield* pausedReads;
          const { send } = yield* harnessWithAuthorizer(paused.layer);
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          const opened = yield* send.get(`/v1/events?scope=org:${org}`, bob);
          const pull = yield* Stream.toPull(framesOf(opened));
          const openedFrames = yield* pull;
          assert.deepStrictEqual(openedFrames, [": open"]);
          const passes = 5;
          yield* paused.arm(membership.person.id, passes);
          yield* answers(
            send.patch(`/v1/projects/${project.id}`, cookie, {
              name: "never-settled",
              revision: project.revision,
            }),
            200,
          );
          yield* answers(
            send.patch(`/v1/memberships/${membership.id}`, cookie, {
              roleId: Access.OPERATOR_ROLE_ID,
            }),
            200,
          );
          const rest = yield* pull.pipe(restOf, Effect.forkScoped);
          const commits = yield* CommitCoordinator;
          const changeRights = commits.commit(
            Effect.map(
              rightsChanged({ scope: Access.orgScope(org), resourceId: membership.id }),
              (rights) => ({ result: undefined, events: [rights] }),
            ),
          );
          yield* Effect.repeat(
            Effect.andThen(paused.reached, Effect.andThen(changeRights, paused.release)),
            { times: passes - 1 },
          );
          const seen = yield* Fiber.join(rest);
          assert.deepStrictEqual(Arr.map(seen, typeOf), ["reset"]);
          assert.include(seen[0], "overflow");
        }),
      ),
    );

    it.effect(
      "streams backup and network events only to callers who may read them",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        const role = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, {
            name: "Watcher",
            permissions: [],
          })
          .pipe(bodyAs(Access.Role));
        const membership = yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
        const bob = yield* signIn(send, "bob");
        const opened = yield* send.get(`/v1/events?scope=project:${project.id}`, bob);
        const stream = yield* watch(opened);
        const openFrame = yield* stream.next;
        assert.strictEqual(openFrame, ": open");

        const projectScope = Access.projectScope(project.id);
        const backup = yield* Ids.make("bak");
        const domain = yield* Ids.make("dom");
        const volume = yield* Ids.make("vol");
        const build = yield* Ids.make("bld");
        const commits = yield* CommitCoordinator;
        /**
         * A backup, a backup deletion, a domain change, a change to a volume and a build no one
         * reaches but whoever reads the project, then a change of a server anyone sees.
         */
        const drafts = (now: number): ReadonlyArray<Events.EventDraft> => [
          {
            type: "backup.changed",
            at: DateTime.makeUnsafe(now),
            scope: projectScope,
            resourceId: backup,
            revision: null,
            data: { state: "done", sizeBytes: 10 },
          },
          resourceDeleted({ scope: projectScope, resourceId: backup, now }),
          {
            type: "domain.changed",
            at: DateTime.makeUnsafe(now),
            scope: Access.unitScope(first.id),
            resourceId: domain,
            revision: 1,
            data: { hostname: "play.example.com", state: "active" },
          },
          resourceChanged({
            scope: projectScope,
            resourceId: volume,
            revision: null,
            kind: "volume",
            now,
          }),
          resourceChanged({
            scope: projectScope,
            resourceId: build,
            revision: 1,
            kind: "build",
            now,
          }),
          resourceChanged({
            scope: Access.unitScope(first.id),
            resourceId: first.id,
            revision: null,
            kind: "unit",
            now,
          }),
        ];
        const announce = Effect.flatMap(Clock.currentTimeMillis, (now) =>
          commits.commit(Effect.succeed({ result: undefined, events: drafts(now) })),
        );
        const untilServer = Effect.gen(function* () {
          const seen: Array<string> = [];
          while (!Str.includes(`"resourceId":"${first.id}"`)(seen.at(-1) ?? "")) {
            const next = yield* stream.next;
            seen.push(next);
          }
          return Arr.map(seen, typeOf);
        });

        // Network never reads below Read: REST lists domains to every member, and so does SSE.
        yield* answers(send.get(`/v1/units/${first.id}/domains`, bob), 200);
        // Bob reaches no volume: the project's backups list empty for him, as on the stream.
        const listed = yield* send
          .get(`/v1/projects/${project.id}/backups`, bob)
          .pipe(bodyAs(Backups.BackupList));
        assert.deepStrictEqual(listed.backups, []);
        yield* announce;
        const hidden = yield* untilServer;
        assert.deepStrictEqual(hidden, ["domain.changed", "resource.changed"]);

        yield* send.patch(`/v1/memberships/${membership.id}`, cookie, {
          roleId: Access.VIEWER_ROLE_ID,
        });
        const invalidated = yield* stream.next;
        assert.strictEqual(typeOf(invalidated), "capabilities.invalidated");
        yield* announce;
        const shown = yield* untilServer;
        assert.deepStrictEqual(shown, [
          "backup.changed",
          "resource.deleted",
          "domain.changed",
          "resource.changed",
          "resource.changed",
          "resource.changed",
        ]);
      }),
    );

    it.effect(
      "closes at the credential's expiry after heartbeats and while a commit's publication is held",
      withAdmin(function* ({ send, cookie }, { org }) {
        const briefToken = (name: string) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            send
              .post("/v1/me/tokens", cookie, {
                name,
                grants: [],
                expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 50_000)),
              })
              .pipe(bodyAs(Created)),
          );

        const quiet = yield* briefToken("brief-quiet");
        const opened = yield* send("/v1/events?scope=me", { bearer: quiet.secret });
        assert.strictEqual(opened.status, 200);
        const stream = yield* watch(opened);
        const frame = yield* stream.next;
        assert.strictEqual(frame, ": open");
        for (const _ of Arr.range(1, 3)) {
          yield* TestClock.adjust("15 seconds");
          const ping = yield* stream.next;
          assert.strictEqual(ping, ": ping");
        }
        yield* TestClock.adjust("5 seconds");
        const remaining = yield* stream.rest;
        assert.deepStrictEqual(remaining, []);

        const { project } = yield* seed(send, cookie, org);
        const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
        const held = yield* briefToken("brief-held");
        const heldOpened = yield* send("/v1/events?scope=me", { bearer: held.secret });
        const pull = yield* Stream.toPull(framesOf(heldOpened));
        yield* pull;
        yield* answers(
          send.patch(`/v1/projects/${project.id}`, cookie, {
            name: "pending",
            revision: project.revision,
          }),
          200,
        );
        const removal = yield* removeHeld(membership, Access.orgScope(org));
        const reader = yield* pull.pipe(restOf, Effect.forkScoped, quiesced);
        yield* TestClock.adjust("50 seconds");
        const atExpiry = reader.pollUnsafe();
        yield* removal.publish;
        assert.deepStrictEqual(
          atExpiry === undefined ? "still reading" : Exit.getSuccess(atExpiry),
          Option.some([]),
        );
      }),
    );

    it.effect(
      "streams unit.metrics only where the unit is visible, with no id to move the cursor",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        const other = yield* send
          .post(`/v1/orgs/${org}/projects`, cookie, { name: "elsewhere" })
          .pipe(bodyAs(Catalog.Project));
        const mine = yield* send
          .get(`/v1/events?scope=project:${project.id}`, cookie)
          .pipe(Effect.flatMap(watch));
        const theirs = yield* send
          .get(`/v1/events?scope=project:${other.id}`, cookie)
          .pipe(Effect.flatMap(watch));
        const mineOpen = yield* mine.next;
        const theirsOpen = yield* theirs.next;
        assert.strictEqual(mineOpen, ": open");
        assert.strictEqual(theirsOpen, ": open");

        const bus = yield* EventBus;
        yield* bus.publishMetrics({
          type: "unit.metrics",
          scope: Access.unitScope(first.id),
          resourceId: first.id,
          data: {
            runId: Ids.RunId.make(`run_${NOWHERE}`),
            sampledAt: first.createdAt,
            intervalMs: 2000,
            cpuCores: 0.25,
            memoryBytes: 1024,
            rxBytesTotal: 1,
            txBytesTotal: 2,
            readBytesTotal: 3,
            writtenBytesTotal: 4,
          },
        });
        const sample = yield* mine.next;
        assert.strictEqual(typeOf(sample), "unit.metrics");
        assert.isUndefined(idOf(sample));
        assert.include(sample, first.id);

        yield* send.patch(`/v1/units/${first.id}`, cookie, { name: "renamed", revision: 1 });
        const changed = yield* mine.next;
        assert.strictEqual(typeOf(changed), "resource.changed");
        assert.isDefined(idOf(changed));
        yield* send.patch(`/v1/projects/${other.id}`, cookie, {
          name: "still-elsewhere",
          revision: 1,
        });
        const unrelated = yield* theirs.next;
        assert.strictEqual(typeOf(unrelated), "resource.changed");
        assert.notInclude(unrelated, first.id);
      }),
    );

    it.effect(
      "tells a subscriber that fell behind to start over",
      withSeed(
        function* ({ send, cookie, project, first, second }) {
          const stream = yield* send.get(`/v1/events?scope=project:${project.id}`, cookie);
          yield* TestCatalog.retire(first.id);
          yield* TestCatalog.retire(second.id);
          const frames = yield* rest(stream);
          assert.deepStrictEqual(Arr.map(frames, typeOf), [
            ": open",
            "capabilities.invalidated",
            "resource.deleted",
            "reset",
          ]);
          assert.include(frames[3], "overflow");
        },
        { ring: { subscriberBuffer: 2 } },
      ),
    );

    it.effect(
      "moves a stream past a backlog it overflowed on, so reconnecting does not reset again",
      withSeed(
        function* ({ send, cookie, project, first, second }) {
          // A tab left open: its `me` cursor falls behind events it never sees, more than fit.
          const snapshot = yield* send
            .get(`/v1/projects/${project.id}/units`, cookie)
            .pipe(bodyAs(Catalog.UnitList));
          yield* TestCatalog.retire(first.id);
          yield* TestCatalog.retire(second.id);

          const behind = yield* send.get(`/v1/events?scope=me&after=${snapshot.cursor}`, cookie);
          const frames = yield* rest(behind);
          const last = frames.at(-1) ?? "";
          assert.strictEqual(typeOf(last), "reset");
          assert.include(last, "overflow");
          const resume = idOf(last);
          assert.isDefined(resume);

          // What the browser sends back on its own: the stream now stays open, live.
          const opened = yield* send("/v1/events?scope=me", {
            cookie,
            headers: { "last-event-id": resume ?? "" },
          });
          const stream = yield* watch(opened);
          assert.strictEqual(yield* stream.next, ": open");
          yield* TestClock.adjust("15 seconds");
          assert.strictEqual(yield* stream.next, ": ping");
        },
        { ring: { subscriberBuffer: 2 } },
      ),
    );

    it.effect(
      "accepts an invite to a power-only role and notifies token me streams of owner org grants",
      withApi(function* ({ send }, { org }) {
        const adminCookie = yield* signIn(send);

        // Custom power-only role (no member.list).
        const powerRole = yield* send
          .post(`/v1/orgs/${org}/roles`, adminCookie, {
            name: "power-only",
            permissions: ["power.control", "power.update"],
          })
          .pipe(bodyAs(Access.Role));
        const org2 = yield* send
          .post("/v1/orgs", adminCookie, {
            name: "second-org",
            budget: { cpuMillis: 2000, memoryMiB: 2048, diskMiB: 10_240 },
          })
          .pipe(bodyAs(Access.Organisation));

        // Sam views org2, then joins `org` with the power-only role.
        const firstInvite = yield* send
          .post("/v1/invites", adminCookie, {
            scope: `org:${org2.id}`,
            roleId: Access.VIEWER_ROLE_ID,
          })
          .pipe(bodyAs(Access.InviteCreated));
        yield* send("/v1/invites/accept", {
          method: "POST",
          json: {
            code: firstInvite.code,
            username: "sam",
            password: PASSWORD,
          },
        });
        const samCookie = yield* signIn(send, "sam");

        const invite = yield* send
          .post("/v1/invites", adminCookie, { scope: `org:${org}`, roleId: powerRole.id })
          .pipe(bodyAs(Access.InviteCreated));
        const firstAccept = yield* send.post("/v1/me/invites/accept", samCookie, {
          code: invite.code,
        });
        assert.strictEqual(firstAccept.status, 201);

        // Sam's token is granted org2 only, yet Sam joining org3 turns its answers there from
        // deny to ask: its `me` stream is told.
        const org3 = yield* send
          .post("/v1/orgs", adminCookie, {
            name: "third-org",
            budget: { cpuMillis: 2000, memoryMiB: 2048, diskMiB: 10_240 },
          })
          .pipe(bodyAs(Access.Organisation));
        const token = yield* send
          .post("/v1/me/tokens", samCookie, {
            expiresAt: null,
            name: "sam-bot",
            grants: [{ scope: `org:${org2.id}`, roleId: Access.VIEWER_ROLE_ID }],
          })
          .pipe(bodyAs(Created));
        const meStream = yield* send("/v1/events?scope=me", { bearer: token.secret }).pipe(
          Effect.flatMap(watch),
        );
        const openFrame = yield* meStream.next;
        assert.strictEqual(openFrame, ": open");
        const membership = yield* as(Access.Membership)(firstAccept.json);
        yield* send.post("/v1/memberships", adminCookie, {
          personId: membership.person.id,
          scope: `org:${org3.id}`,
          roleId: Access.OPERATOR_ROLE_ID,
        });
        const frame = yield* meStream.next;
        assert.strictEqual(typeOf(frame), "capabilities.invalidated");
      }),
    );

    it.effect(
      "invalidates both sides' streams when a share is revoked, its scope deleted, or its org deleted",
      withApi(function* ({ send }, { org }) {
        const adminCookie = yield* signIn(send);
        const other = yield* send
          .post("/v1/orgs", adminCookie, { name: "receiver-org", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        const third = yield* send
          .post("/v1/orgs", adminCookie, { name: "ephemeral-org", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));

        const sourceInvite = yield* send
          .post("/v1/invites", adminCookie, {
            scope: Access.orgScope(org),
            roleId: Access.VIEWER_ROLE_ID,
          })
          .pipe(bodyAs(Access.InviteCreated));
        yield* answers(
          send("/v1/invites/accept", {
            method: "POST",
            json: { code: sourceInvite.code, username: "srcview", password: PASSWORD },
          }),
          201,
        );
        const srcCookie = yield* signIn(send, "srcview");

        const recvInvite = yield* send
          .post("/v1/invites", adminCookie, {
            scope: Access.orgScope(other.id),
            roleId: Access.VIEWER_ROLE_ID,
          })
          .pipe(bodyAs(Access.InviteCreated));
        yield* answers(
          send("/v1/invites/accept", {
            method: "POST",
            json: { code: recvInvite.code, username: "rcvview", password: PASSWORD },
          }),
          201,
        );
        const rcvCookie = yield* signIn(send, "rcvview");

        const project = yield* send
          .post(`/v1/orgs/${org}/projects`, adminCookie, { name: "shared-proj" })
          .pipe(bodyAs(Catalog.Project));
        const serverNamed = (name: string) =>
          send
            .post(`/v1/projects/${project.id}/units`, adminCookie, { name, kind: "game" })
            .pipe(asUnit);
        const shared = yield* serverNamed("shared");
        const second = yield* serverNamed("second");

        const srcStream = yield* send
          .get(`/v1/events?scope=${Access.orgScope(org)}`, srcCookie)
          .pipe(Effect.flatMap(watch));
        const rcvStream = yield* send
          .get(`/v1/events?scope=${Access.orgScope(other.id)}`, rcvCookie)
          .pipe(Effect.flatMap(watch));
        const expectFrame = Effect.fn("Api.test.expectFrame")(function* (
          stream: { readonly next: Effect.Effect<string> },
          expected: string,
        ) {
          const raw = yield* stream.next;
          assert.strictEqual(expected === ": open" ? raw : typeOf(raw), expected);
        });

        const expectShareChange = Effect.fn("Api.test.expectShareChange")(function* (stream: {
          readonly next: Effect.Effect<string>;
        }) {
          yield* expectFrame(stream, "capabilities.invalidated");
          const appended = yield* stream.next;
          assert.strictEqual(typeOf(appended), "history.appended");
          // The entry is read with the reader's own rights; the frame names nobody.
          assert.notMatch(appended, /person:|token:|actor/u);
          assert.notInclude(appended, ADMIN.username);
        });

        yield* expectFrame(srcStream, ": open");
        yield* expectFrame(rcvStream, ": open");

        // Sharing, then revoking, tells both sides.
        const created = yield* send
          .post("/v1/shares", adminCookie, {
            scope: Access.unitScope(shared.id),
            receivingOrgId: other.id,
          })
          .pipe(bodyAs(Access.Share));
        yield* expectShareChange(srcStream);
        yield* expectShareChange(rcvStream);

        yield* answers(send.delete(`/v1/shares/${created.id}`, adminCookie), 204);
        yield* expectShareChange(srcStream);
        yield* expectShareChange(rcvStream);

        // Deleting the shared server tells the receiver.
        yield* answers(
          send.post("/v1/shares", adminCookie, {
            scope: Access.unitScope(shared.id),
            receivingOrgId: other.id,
          }),
          201,
        );
        yield* expectShareChange(srcStream);
        yield* expectShareChange(rcvStream);

        yield* TestCatalog.retire(shared.id);
        const retired = [yield* srcStream.next, yield* srcStream.next, yield* srcStream.next];
        assert.deepStrictEqual(retired.map(typeOf).toSorted(), [
          "capabilities.invalidated",
          "history.appended",
          "resource.deleted",
        ]);
        yield* expectShareChange(rcvStream);

        // Deleting the receiving organisation tells the source.
        yield* answers(
          send.post("/v1/shares", adminCookie, {
            scope: Access.unitScope(second.id),
            receivingOrgId: third.id,
          }),
          201,
        );
        yield* expectShareChange(srcStream);

        yield* answers(send.delete(`/v1/orgs/${third.id}`, adminCookie), 204);
        yield* expectShareChange(srcStream);
      }),
    );
  });
});
