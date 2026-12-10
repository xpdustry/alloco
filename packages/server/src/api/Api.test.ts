import { Access, Catalog, Events, Ids, Runtime } from "@alloco/contract";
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
import { SqlClient } from "effect/sql";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { TestClock } from "effect/testing";

import { Authenticator } from "#access/Authenticator.ts";
import { Authorizer, rightsChanged } from "#access/Authorizer.ts";
import { ADMIN, NOWHERE, select } from "#access/TestAccess.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { recipeYaml } from "#catalog/TestRecipes.ts";
import { resourceChanged, resourceDeleted } from "#events/Drafts.ts";
import { EventBus } from "#events/EventBus.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  answerText,
  as,
  asUnit,
  Created,
  encodeJson,
  framesOf,
  harness,
  harnessWithAuthorizer,
  HOST,
  inviteBob,
  isCursor,
  makeVolume,
  MiB,
  PASSWORD,
  PORT,
  Problem,
  PROJECT,
  refused,
  revisionAt,
  type Request,
  seed,
  type Sent,
  sessionOf,
  signIn,
  typeOf,
  watch,
} from "./TestHttp.ts";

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
          real.watch(principal, (viewer) =>
            Effect.andThen(hold(viewer.actor.personId), body(viewer)),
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
      SqlClient.SqlClient.use((sql) =>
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
    it.effect("guards every answer, refuses unknown hosts with 421", () =>
      TestLifecycle.world(() =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const health = yield* send("/v1/healthz");
          assert.strictEqual(health.status, 200);
          assert.deepStrictEqual(health.json, { status: "ok", version: "0.0.0", buildId: "0.0.0" });
          assert.strictEqual(health.headers["x-frame-options"], "DENY");
          assert.strictEqual(health.headers["x-content-type-options"], "nosniff");
          assert.strictEqual(health.headers["referrer-policy"], "no-referrer");
          assert.strictEqual(health.headers["cache-control"], "no-store");
          assert.include(health.headers["content-security-policy"], "frame-ancestors 'none'");
          assert.include(health.headers["content-security-policy"], `ws://${HOST}`);

          const rebound = yield* send("/v1/healthz", { host: `evil.test:${PORT}` });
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
      ),
    );

    it.effect("refuses cookie mutations from other origins, not bearer ones", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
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

          const minted = yield* send("/v1/me/tokens", {
            method: "POST",
            cookie,
            json: {
              name: "ci",
              grants: [{ scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID }],
            },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const bearer = yield* create({ bearer: minted.secret, json: { name: "from-ci" } });
          assert.strictEqual(bearer.status, 201);
          // A forged bearer never falls back to the cookie riding along.
          const forged = yield* create({ bearer: "tok_nope", cookie, json: { name: "forged" } });
          assert.strictEqual(forged.status, 401);
        }),
      ),
    );

    it.effect("lists a token the organisations it holds a role in, not all its owner's", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const other = yield* send("/v1/orgs", {
            method: "POST",
            cookie,
            json: { name: "friends", budget: ADMIN.budget },
          }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
          const listed = (request: Request) =>
            send("/v1/orgs", request).pipe(
              Effect.flatMap((sent) => as(Access.OrganisationList)(sent.json)),
              Effect.map(({ organisations }) => Arr.map(organisations, ({ id }) => id)),
            );
          const minted = yield* send("/v1/me/tokens", {
            method: "POST",
            cookie,
            json: {
              name: "narrow",
              grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
            },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const owners = yield* listed({ cookie });
          const narrow = yield* listed({ bearer: minted.secret });
          assert.sameMembers(owners, [org, other.id]);
          assert.deepStrictEqual(narrow, [org]);
          yield* answersProblem(send(`/v1/orgs/${other.id}`, { bearer: minted.secret }), 404);
        }),
      ),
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

          const me = yield* send("/v1/me", { cookie: session.value });
          assert.strictEqual(me.status, 200);
          const read = yield* as(Access.Me)(me.json);
          assert.strictEqual(read.person.username, ADMIN.username);
          assert.isTrue(isCursor(read.cursor));
          assert.deepStrictEqual(
            read.node,
            Access.BUILT_IN_ROLES.find((role) => role.id === Access.NODE_ADMIN_ROLE_ID)?.levels,
          );

          const out = yield* send("/v1/auth/logout", { method: "POST", cookie: session.value });
          assert.strictEqual(out.status, 204);
          assert.strictEqual(sessionOf(out).value, "");

          // Revoking another session ends it.
          const primary = yield* signIn(send);
          const extra = yield* send("/v1/auth/login", {
            method: "POST",
            json: { username: ADMIN.username, password: PASSWORD },
          }).pipe(Effect.flatMap((sent) => as(Access.SignedIn)(sent.json)));
          yield* answers(
            send(`/v1/me/sessions/${extra.sessionId}`, { method: "DELETE", cookie: primary }),
            204,
          );

          const gone = yield* send("/v1/me", { cookie: session.value });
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

    it.effect("answers malformed and unusable payloads as RFC 9457 problems", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const malformed = yield* send(`/v1/orgs/${org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "" },
          });
          assert.strictEqual(malformed.status, 400);
          assert.strictEqual(malformed.headers["content-type"], "application/problem+json");
          const { project, first } = yield* seed(send, cookie, org);
          const retuned = yield* send(`/v1/units/${first.id}`, {
            method: "PATCH",
            cookie,
            json: { limits: { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 256 } },
          });
          assert.strictEqual(
            retuned.status,
            400,
            "a change to what a server holds names its revision",
          );
          const unreachable = yield* send(`/v1/projects/${project.id}/units`, {
            method: "POST",
            cookie,
            json: { name: "late", kind: "app", startsAfter: [`unt_${NOWHERE}`] },
          });
          assert.strictEqual(unreachable.status, 422);
          assert.strictEqual(unreachable.headers["content-type"], "application/problem+json");
          const problem = yield* as(Problem)(unreachable.json);
          assert.strictEqual(problem.type, "https://alloco.dev/problems/validation");
          const hidden = yield* send(`/v1/units/unt_${NOWHERE}`, { cookie });
          assert.strictEqual(hidden.status, 404);
        }),
      ),
    );
  });

  describe("resources", () => {
    it.effect("round-trips organisations, projects, units, ports, recipes and variables", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const orgs = yield* send("/v1/orgs", { cookie }).pipe(
            Effect.flatMap((sent) => as(Access.OrganisationList)(sent.json)),
          );
          assert.deepStrictEqual(
            Arr.map(orgs.organisations, (one) => one.id),
            [org],
          );
          const checks = yield* send("/v1/checks", {
            method: "POST",
            cookie,
            json: {
              checks: [
                { action: "project.create", targets: { org } },
                { action: "node.health.read", targets: {} },
              ],
            },
          }).pipe(Effect.flatMap((sent) => as(Access.CheckResult)(sent.json)));
          assert.deepStrictEqual(
            Arr.map(checks.decisions, (decision) => decision.status),
            ["allow", "allow"],
          );

          const recipe = yield* send("/v1/recipes", {
            method: "POST",
            cookie,
            json: { slug: "mindustry", name: "Mindustry", yaml: recipeYaml("example") },
          }).pipe(Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)));
          const { project, first } = yield* seed(send, cookie, org);
          const renamed = yield* send(`/v1/units/${first.id}`, {
            method: "PATCH",
            cookie,
            json: { name: "lobby", revision: 1 },
          }).pipe(Effect.flatMap((sent) => asUnit(sent.json)));
          assert.deepStrictEqual([renamed.name, renamed.revision], ["lobby", 2]);
          assert.deepStrictEqual(renamed.limits, first.limits);

          yield* send(`/v1/orgs/${org}/port-ranges`, {
            method: "POST",
            cookie,
            json: { fromPort: 30_000, toPort: 30_010 },
          });
          const port = yield* send(`/v1/units/${first.id}/ports`, {
            method: "POST",
            cookie,
            json: { containerPort: 6567, protocol: "udp", hostPort: 30_001 },
          });
          assert.strictEqual(port.status, 201);
          const addedPort = yield* as(Catalog.UnitPort)(port.json);
          const ports = yield* send(`/v1/units/${first.id}/ports`, { cookie }).pipe(
            Effect.flatMap((sent) => as(Catalog.PortList)(sent.json)),
          );
          assert.deepStrictEqual(
            Arr.map(ports.ports, (one) => one.hostPort),
            [30_001],
          );
          yield* answers(
            send(`/v1/units/${first.id}/ports/${addedPort.id}`, { method: "DELETE", cookie }),
            204,
          );

          const edited = yield* send(`/v1/projects/${project.id}/variables`, {
            method: "POST",
            cookie,
            json: {
              edits: [
                { op: "set", key: "MODE", kind: "value", value: "pvp", revision: null },
                { op: "set", key: "RCON", kind: "secret", value: "s3cret-value", revision: null },
              ],
            },
          });
          const editedText = yield* encodeJson(edited.json).pipe(Effect.orDie);
          assert.notInclude(editedText, "s3cret-value");
          const listed = yield* send(`/v1/projects/${project.id}/variables`, { cookie }).pipe(
            Effect.flatMap((sent) => as(Catalog.VariableList)(sent.json)),
          );
          assert.deepStrictEqual(
            Arr.map(listed.variables, (variable) => [variable.key, variable.value]),
            [
              ["MODE", "pvp"],
              ["RCON", null],
            ],
          );
          const revealed = yield* send(`/v1/projects/${project.id}/variables/RCON/reveal`, {
            method: "POST",
            cookie,
          });
          assert.strictEqual(revealed.status, 200);
          assert.deepStrictEqual(revealed.json, { value: "s3cret-value" });
          assert.strictEqual(revealed.headers["cache-control"], "no-store");
          yield* answersProblem(
            send(`/v1/projects/${project.id}/variables/MODE/reveal`, { method: "POST", cookie }),
            404,
          );

          const units = yield* send(`/v1/projects/${project.id}/units`, { cookie }).pipe(
            Effect.flatMap((sent) => as(Catalog.UnitList)(sent.json)),
          );
          assert.strictEqual(units.units.length, 2);
          assert.isTrue(isCursor(units.cursor));
          const health = yield* send("/v1/node/health", { cookie });
          assert.strictEqual(health.status, 200);
          yield* answers(send(`/v1/recipes/${recipe.id}`, { cookie }), 200);
          yield* answers(send(`/v1/units/${first.id}`, { method: "DELETE", cookie }), 202);
          yield* answers(send(`/v1/projects/${project.id}`, { method: "DELETE", cookie }), 409);
        }),
      ),
    );

    it.effect("lists a recipe's revisions newest first, each PATCH of new YAML adding one", () =>
      TestLifecycle.world(() =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const recipe = yield* send("/v1/recipes", {
            method: "POST",
            cookie,
            json: { slug: "paper", name: "Paper", yaml: recipeYaml("one") },
          }).pipe(Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)));
          let revision = recipe.revision;
          for (const yaml of [recipeYaml("two"), recipeYaml("three"), recipeYaml("one")]) {
            const saved = yield* send(`/v1/recipes/${recipe.id}`, {
              method: "PATCH",
              cookie,
              json: { yaml, revision },
            }).pipe(Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)));
            revision = saved.revision;
          }
          const page = (query: string) =>
            send(`/v1/recipes/${recipe.id}/revisions${query}`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Catalog.RecipeRevisionList)(sent.json)),
            );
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
            send(`/v1/recipes/${recipe.id}/revisions/${revision}`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Catalog.RecipeRevisionSnapshot)(sent.json)),
            );
          const third = yield* read(first.revisions[1]?.id);
          assert.deepInclude(third.revision, { number: 3, yaml: recipeYaml("three") });
          yield* answers(send(`/v1/recipes/rcp_${NOWHERE}/revisions`, { cookie }), 404);
          yield* answers(
            send(`/v1/recipes/${recipe.id}/revisions/rcv_${NOWHERE}`, { cookie }),
            404,
          );
        }),
      ),
    );

    it.effect("moves a membership and shares a unit once", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { first } = yield* seed(send, cookie, org);
          const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
          const moved = yield* send(`/v1/memberships/${membership.id}`, {
            method: "PATCH",
            cookie,
            json: { roleId: Access.OPERATOR_ROLE_ID },
          });
          assert.strictEqual(moved.status, 200);

          const other = yield* send("/v1/orgs", {
            method: "POST",
            cookie,
            json: { name: "friends", budget: ADMIN.budget },
          }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
          const shared = yield* send("/v1/shares", {
            method: "POST",
            cookie,
            json: { scope: Access.unitScope(first.id), receivingOrgId: other.id },
          });
          assert.strictEqual(shared.status, 201);
          const made = yield* as(Access.Share)(shared.json);
          const again = yield* send("/v1/shares", {
            method: "POST",
            cookie,
            json: { scope: Access.unitScope(first.id), receivingOrgId: other.id },
          });
          const toSelf = yield* send("/v1/shares", {
            method: "POST",
            cookie,
            json: { scope: Access.unitScope(first.id), receivingOrgId: org },
          });
          assert.deepStrictEqual([again.status, toSelf.status], [409, 422]);
          const incoming = yield* send(`/v1/orgs/${other.id}/shares`, { cookie }).pipe(
            Effect.flatMap((sent) => as(Access.SharesOverview)(sent.json)),
          );
          assert.deepStrictEqual(
            [incoming.outgoing, Arr.map(incoming.incoming, ({ id }) => id)],
            [[], [made.id]],
          );
          const revoked = yield* send(`/v1/shares/${made.id}`, { method: "DELETE", cookie });
          assert.strictEqual(revoked.status, 204);
        }),
      ),
    );
  });

  describe("tenancy", () => {
    // Concealment.test.ts walks every `/v1` HttpApi endpoint; the SSE stream is served beside it.
    it.effect(
      "answers another organisation's event scopes exactly like ones that never existed",
      () =>
        TestLifecycle.world(({ org: orgA }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const orgB = yield* send("/v1/orgs", {
              method: "POST",
              cookie,
              json: { name: "beta", budget: ADMIN.budget },
            }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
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
                  Effect.flatMap(send(`/v1/events?scope=${kind}:${id}`, { cookie: bob }), (sent) =>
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
        ),
    );

    it.effect("streams nothing of another organisation's creates, updates and deletes", () =>
      TestLifecycle.world(({ org: orgA }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const orgB = yield* send("/v1/orgs", {
            method: "POST",
            cookie,
            json: { name: "beta", budget: ADMIN.budget },
          }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
          const membership = yield* inviteBob(
            send,
            cookie,
            Access.orgScope(orgB.id),
            Access.OWNER_ROLE_ID,
          );
          const bob = yield* signIn(send, "bob");
          /** Bob's stream on `scope`, past its `: open` frame. */
          const open = (scope: string) =>
            Effect.flatMap(send(`/v1/events?scope=${scope}`, { cookie: bob }), (opened) =>
              Effect.tap(watch(opened), (live) => live.next),
            );
          const orgStream = yield* open(`org:${orgB.id}`);
          const meStream = yield* open("me");

          const { project, first, second } = yield* seed(send, cookie, orgA);
          yield* send(`/v1/units/${first.id}`, {
            method: "PATCH",
            cookie,
            json: { name: "renamed", revision: first.revision },
          });
          yield* send(`/v1/units/${first.id}/variables`, {
            method: "POST",
            cookie,
            json: {
              edits: [
                { op: "set", key: "TOKEN", kind: "secret", value: "hunter2", revision: null },
              ],
            },
          });
          yield* TestCatalog.retire(second.id);
          yield* TestCatalog.retire(first.id);
          yield* answers(send(`/v1/projects/${project.id}`, { method: "DELETE", cookie }), 204);
          // A project made in org B right after org A's deletes changes Bob's scopes before his
          // streams read org A's queued rights.changed: neither may carry anything of org A's.
          const projectB = yield* send(`/v1/orgs/${orgB.id}/projects`, {
            method: "POST",
            cookie,
            json: { name: "beta-proj" },
          }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
          const orgFrame = yield* orgStream.next;
          yield* send(`/v1/memberships/${membership.id}`, {
            method: "PATCH",
            cookie,
            json: { roleId: Access.OPERATOR_ROLE_ID },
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
      ),
    );

    it.effect(
      "invalidates a person's me stream when their node membership or node role changes",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const bobMembership = yield* inviteBob(
              send,
              cookie,
              Access.orgScope(org),
              Access.VIEWER_ROLE_ID,
            );
            const bob = yield* signIn(send, "bob");
            const meStream = yield* Effect.flatMap(
              send("/v1/events?scope=me", { cookie: bob }),
              (opened) => Effect.tap(watch(opened), (live) => live.next),
            );

            const custom = yield* send("/v1/node/roles", {
              method: "POST",
              cookie,
              json: {
                name: "Node helper",
                levels: {
                  console: "none",
                  power: "none",
                  data: "none",
                  config: "none",
                  network: "none",
                  access: "read",
                  node: "none",
                },
              },
            }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));

            const granted = yield* send("/v1/memberships", {
              method: "POST",
              cookie,
              json: {
                personId: bobMembership.person.id,
                scope: Access.NODE_SCOPE,
                roleId: custom.id,
              },
            }).pipe(Effect.flatMap((sent) => as(Access.Membership)(sent.json)));
            const afterGrant = yield* meStream.next;
            assert.strictEqual(typeOf(afterGrant), "capabilities.invalidated");

            yield* answers(
              send(`/v1/node/roles/${custom.id}`, {
                method: "PATCH",
                cookie,
                json: {
                  name: custom.name,
                  levels: { ...custom.levels, node: "read" },
                  revision: custom.revision,
                },
              }),
              200,
            );
            const afterRoleEdit = yield* meStream.next;
            assert.strictEqual(typeOf(afterRoleEdit), "capabilities.invalidated");

            yield* answers(
              send(`/v1/memberships/${granted.id}`, {
                method: "PATCH",
                cookie,
                json: { roleId: Access.NODE_VIEWER_ROLE_ID },
              }),
              200,
            );
            const afterMove = yield* meStream.next;
            assert.strictEqual(typeOf(afterMove), "capabilities.invalidated");

            yield* answers(
              send(`/v1/memberships/${granted.id}`, { method: "DELETE", cookie }),
              204,
            );
            const afterRemove = yield* meStream.next;
            assert.strictEqual(typeOf(afterRemove), "capabilities.invalidated");
          }),
        ),
    );
  });

  describe("runtime", () => {
    it.effect("streams a unit's state as it starts, matching its snapshot", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.desire(first.id);
          yield* TestLifecycle.mount(first.id, volume.id, "/data");
          const stream = yield* send(`/v1/events?scope=unit:${first.id}`, { cookie }).pipe(
            Effect.flatMap(watch),
          );
          const opened = yield* stream.next;
          assert.strictEqual(opened, ": open");

          yield* answers(
            send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie }),
            200,
          );
          yield* TestLifecycle.started(first.id);
          let running = false;
          while (!running) {
            const frame = yield* stream.next;
            if (typeOf(frame) !== "unit.state") continue;
            const data = Arr.findFirst(Str.split(frame, "\n"), Str.startsWith("data: "));
            const event = yield* decodeStateFrame(Option.getOrThrow(data).slice(6));
            running = event.data.state === "running";
          }
          const { unit } = yield* send(`/v1/units/${first.id}`, { cookie }).pipe(
            Effect.flatMap((sent) => as(Catalog.UnitSnapshot)(sent.json)),
          );
          assert.strictEqual(unit.observedState, "running");
          assert.isNotNull(unit.runtime.startedAt);
        }),
      ),
    );

    it.effect("streams volume changes, reads usage, and refuses a cap below usage", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const stream = yield* send(`/v1/events?scope=project:${project.id}`, { cookie }).pipe(
            Effect.flatMap(watch),
          );
          const opened = yield* stream.next;
          assert.strictEqual(opened, ": open");

          const world = yield* makeVolume(send, cookie, project.id, "world");
          const changed = yield* stream.next;
          assert.strictEqual(typeOf(changed), "resource.changed");
          assert.include(changed, '"kind":"volume"');
          assert.include(changed, world.id);

          yield* TestLifecycle.holds(world.id, 10 * MiB);
          const usage = yield* send(`/v1/volumes/${world.id}/usage`, { cookie }).pipe(
            Effect.flatMap((sent) => as(Runtime.VolumeUsageSnapshot)(sent.json)),
          );
          assert.deepStrictEqual(
            [usage.usage.bytesUsed, usage.usage.capBytes, usage.usage.source],
            [10 * MiB, 64 * MiB, "walk"],
          );
          const below = yield* refused(
            send(`/v1/volumes/${world.id}/cap`, {
              method: "PATCH",
              cookie,
              json: { capBytes: MiB, revision: world.revision },
            }),
            409,
          );
          assert.strictEqual(below.code, "cap_below_usage");
        }),
      ),
    );

    it.effect("maps managed-file and key-patch conflicts and deletions on the wire", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          const files = `/v1/units/${first.id}/managed-files`;
          const made = yield* send(files, {
            method: "POST",
            cookie,
            json: { target: "/data/motd.txt", content: "hi" },
          }).pipe(Effect.flatMap((sent) => as(Runtime.ManagedFile)(sent.json)));
          const script = yield* send(`${files}/${made.id}`, {
            method: "PATCH",
            cookie,
            json: { executable: true, revision: made.revision },
          }).pipe(Effect.flatMap((sent) => as(Runtime.ManagedFile)(sent.json)));
          assert.deepStrictEqual([script.executable, script.revision], [true, 2]);
          const clash = yield* refused(
            send(files, {
              method: "POST",
              cookie,
              json: { target: "/data/motd.txt", content: "" },
            }),
            409,
          );
          assert.strictEqual(clash.code, "managed_file_conflict");
          yield* answers(
            send(`${files}/${made.id}?revision=${script.revision}`, { method: "DELETE", cookie }),
            204,
          );
          const none = yield* send(files, { cookie }).pipe(
            Effect.flatMap((sent) => as(Runtime.ManagedFileList)(sent.json)),
          );
          assert.deepStrictEqual(none.files, []);

          const data = yield* makeVolume(send, cookie, project.id, "data");
          yield* TestLifecycle.mount(first.id, data.id, "/data");
          const patches = `/v1/units/${first.id}/key-patches`;
          const target = "/data/server.properties";
          const set = yield* send(patches, {
            method: "PUT",
            cookie,
            json: {
              target,
              format: "properties",
              entries: [{ key: "motd", value: "alloco" }],
              revision: null,
            },
          }).pipe(Effect.flatMap((sent) => as(Runtime.KeyPatch)(sent.json)));
          const query = `?target=${encodeURIComponent(target)}`;
          yield* answers(
            send(`${patches}${query}&revision=${set.revision}`, { method: "DELETE", cookie }),
            204,
          );
          const gone = yield* refused(
            send(`${patches}${query}&revision=${set.revision}`, { method: "DELETE", cookie }),
            422,
          );
          assert.strictEqual(gone.code, "key_patch_error");
          // An edit of keys someone removed meanwhile does not bring them back.
          const revived = yield* refused(
            send(patches, {
              method: "PUT",
              cookie,
              json: {
                target,
                format: "properties",
                entries: [{ key: "motd", value: "x" }],
                revision: set.revision,
              },
            }),
            409,
          );
          assert.strictEqual(revived.code, "key_patch_conflict");
        }),
      ),
    );

    it.effect("refuses power actions that cannot run over wait state, disk or budget", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first, second } = yield* seed(send, cookie, org);
          yield* TestLifecycle.desire(first.id);
          yield* TestLifecycle.desire(second.id);
          const act = (unit: Ids.UnitId, action: string) =>
            send(`/v1/units/${unit}/actions/${action}`, { method: "POST", cookie });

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
            send(`/v1/orgs/${org}/budget`, {
              method: "PUT",
              cookie,
              json: {
                ...ADMIN.budget,
                cpuMillis: 1000,
                revision: yield* revisionAt(send, cookie, `/v1/orgs/${org}`, "organisation"),
              },
            }),
            200,
          );
          const broke = yield* refused(act(second.id, "start"), 409);
          assert.strictEqual(broke.code, "budget_exceeded");
          assert.include(broke.detail, "cpu");
        }),
      ),
    );

    it.effect("answers 503 for power while the engine is down or rootless, then runs again", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { first } = yield* seed(send, cookie, org);
          yield* TestLifecycle.desire(first.id);
          const otherOrg = yield* send("/v1/orgs", {
            method: "POST",
            cookie,
            json: { name: "outsider", budget: ADMIN.budget },
          }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
          yield* inviteBob(send, cookie, Access.orgScope(otherOrg.id), Access.OWNER_ROLE_ID);
          const bob = yield* signIn(send, "bob");
          const start = (who = cookie) =>
            send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie: who });
          const recheck = () => send("/v1/node/health/recheck", { method: "POST", cookie });

          yield* TestLifecycle.engineDown;
          const offline = yield* answersProblem(start(), 503);
          assert.strictEqual(offline.type, "https://alloco.dev/problems/engine-offline");
          // A caller who cannot see the unit still gets 404, never 503 leaking node state.
          yield* answersProblem(start(bob), 404);
          yield* answersProblem(recheck(), 503);
          yield* answersProblem(
            send(`/v1/units/${first.id}/actions/stop`, { method: "POST", cookie }),
            503,
          );

          yield* TestLifecycle.engineUp(true);
          yield* answersProblem(start(), 503);
          yield* answersProblem(start(bob), 404);
          const report = yield* recheck().pipe(
            Effect.flatMap((sent) => as(Catalog.NodeHealthReport)(sent.json)),
          );
          assert.isNotEmpty(report.checks);

          yield* TestLifecycle.engineUp(false);
          yield* answers(start(), 200);
        }),
      ),
    );

    it.effect("answers 503 before an engine operation takes a lock while the engine is down", () =>
      TestLifecycle.world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project, first } = yield* seed(send, cookie, org);
            const volume = yield* makeVolume(send, cookie, project.id, "world");
            yield* TestLifecycle.prepare(admin, volume.id);
            yield* TestLifecycle.mount(first.id, volume.id, "/data");
            const backup = yield* TestLifecycle.backedUp(volume.id);
            const calls = (who: string) => [
              send(`/v1/volumes/${volume.id}/backups`, { method: "POST", cookie: who }),
              send(`/v1/backups/${backup}/restore`, { method: "POST", cookie: who, json: {} }),
              send(`/v1/units/${first.id}/actions/update`, { method: "POST", cookie: who }),
              send(`/v1/units/${first.id}`, { method: "DELETE", cookie: who }),
              send(`/v1/projects/${project.id}/builds`, {
                method: "POST",
                cookie: who,
                json: { repository: "https://github.com/acme/app", ref: "main" },
              }),
              send(`/v1/units/${first.id}/files/rename`, {
                method: "POST",
                cookie: who,
                json: { from: "/data/a", to: "/data/b" },
              }),
              send(`/v1/units/${first.id}/files/delete`, {
                method: "POST",
                cookie: who,
                json: { path: "/data/a" },
              }),
            ];
            const journaled = select`
              SELECT (SELECT count(*) FROM operation), (SELECT count(*) FROM operation_lock)
            `;
            const before = yield* journaled;

            const otherOrg = yield* send("/v1/orgs", {
              method: "POST",
              cookie,
              json: { name: "outsider", budget: ADMIN.budget },
            }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
            yield* inviteBob(send, cookie, Access.orgScope(otherOrg.id), Access.OWNER_ROLE_ID);
            const bob = yield* signIn(send, "bob");

            yield* TestLifecycle.engineDown;
            for (const call of calls(cookie)) {
              const offline = yield* answersProblem(call, 503);
              assert.strictEqual(offline.type, "https://alloco.dev/problems/engine-offline");
            }
            // A caller who cannot see the target still gets 404, never 503 leaking node state.
            for (const call of calls(bob)) yield* answersProblem(call, 404);
            yield* TestLifecycle.engineUp(true);
            for (const call of calls(cookie)) yield* answersProblem(call, 503);
            const after = yield* journaled;
            assert.deepStrictEqual(after, before, "nothing was journaled or locked");

            yield* TestLifecycle.engineUp(false);
            const [backUp = Effect.die("no call")] = calls(cookie);
            yield* answers(backUp, 202);
          }),
        { helpers: () => Effect.succeed({ exitCode: 0, logs: "" }) },
      ),
    );

    it.effect(
      "answers 503 to a create or edit that runs an operation while the engine is down",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project, first } = yield* seed(send, cookie, org);
            const calls = [
              send(`/v1/projects/${project.id}/units`, {
                method: "POST",
                cookie,
                json: {
                  name: "offline",
                  kind: "app",
                  process: { image: "registry.example/paper@sha256:abc", user: { uid: 1, gid: 1 } },
                },
              }),
              send(`/v1/units/${first.id}`, {
                method: "PATCH",
                cookie,
                json: {
                  revision: first.revision,
                  limits: { cpuMillis: 500, memoryMiB: 256, pidsLimit: 128 },
                },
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
              send(`/v1/units/${first.id}`, {
                method: "PATCH",
                cookie,
                json: { name: "renamed", revision: first.revision },
              }),
              200,
            );
          }),
        ),
    );

    it.effect("refuses power and cancel-wait replays after a caller loses visibility", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          const second = yield* send(`/v1/projects/${project.id}/units`, {
            method: "POST",
            cookie,
            json: { name: "after-first", kind: "game", startsAfter: [first.id] },
          }).pipe(Effect.flatMap((sent) => asUnit(sent.json)));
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
          yield* answers(
            send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie: bob }),
            200,
          );
          yield* answers(
            send(`/v1/units/${first.id}/actions/stop`, { method: "POST", cookie: bob }),
            200,
          );
          yield* answers(
            send(`/v1/units/${second.id}/actions/start`, { method: "POST", cookie: bob }),
            200,
          );
          yield* TestLifecycle.unitIs(second.id, (unit) => unit.state === "waiting");
          yield* answers(
            send(`/v1/units/${second.id}/actions/cancel-wait`, { method: "POST", cookie: bob }),
            200,
          );

          // Revoke Bob's membership: no call may leak state.
          yield* answers(
            send(`/v1/memberships/${membership.id}`, { method: "DELETE", cookie }),
            204,
          );
          yield* answersProblem(
            send(`/v1/units/${first.id}/actions/stop`, { method: "POST", cookie: bob }),
            404,
          );
          yield* answersProblem(
            send(`/v1/units/${second.id}/actions/cancel-wait`, { method: "POST", cookie: bob }),
            404,
          );
        }),
      ),
    );

    it.effect("reads and recovers an operation only for whoever holds its rights", () =>
      TestLifecycle.world(({ admin, org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { first } = yield* seed(send, cookie, org);
          yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          const operation = yield* TestLifecycle.stuckOperation(admin, first.id);
          const path = `/v1/operations/${operation}`;

          const seen = yield* send(path, { cookie: bob }).pipe(
            Effect.flatMap((sent) => as(Runtime.OperationSnapshot)(sent.json)),
          );
          assert.deepStrictEqual(
            [seen.operation.state, Arr.map(seen.operation.steps, (step) => step.state)],
            ["needs_attention", ["needs_attention"]],
          );
          const recover = (who: string) =>
            send(`${path}/recover`, {
              method: "POST",
              cookie: who,
              json: { decision: "abandon" },
            });
          yield* answersProblem(recover(bob), 403);
          const recovered = yield* recover(cookie).pipe(
            Effect.flatMap((sent) => as(Runtime.Operation)(sent.json)),
          );
          assert.strictEqual(recovered.state, "cancelled");
          const done = yield* refused(
            send(`${path}/recover`, { method: "POST", cookie, json: { decision: "retry" } }),
            409,
          );
          assert.strictEqual(done.code, "operation_not_recoverable");
        }),
      ),
    );

    it.effect(
      "reads metrics where power.read reaches, and rechecks the node as its admin only",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { first } = yield* seed(send, cookie, org);
            const metrics = yield* send(`/v1/units/${first.id}/metrics`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Runtime.UnitMetricsSnapshot)(sent.json)),
            );
            assert.deepStrictEqual(metrics.metrics, { unitId: first.id, samples: [], rollups: [] });

            const sibling = yield* send(`/v1/orgs/${org}/projects`, {
              method: "POST",
              cookie,
              json: { name: "sibling" },
            }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
            const own = yield* send(`/v1/projects/${sibling.id}/units`, {
              method: "POST",
              cookie,
              json: { name: "own", kind: "game" },
            }).pipe(Effect.flatMap((sent) => asUnit(sent.json)));
            yield* inviteBob(send, cookie, Access.projectScope(sibling.id));
            const bob = yield* signIn(send, "bob");
            yield* answers(send(`/v1/units/${own.id}/metrics`, { cookie: bob }), 200);
            // Every member reads power where they hold anything; elsewhere the unit is not there.
            yield* answersProblem(send(`/v1/units/${first.id}/metrics`, { cookie: bob }), 404);

            const recheck = (who: string) =>
              send("/v1/node/health/recheck", { method: "POST", cookie: who });
            const report = yield* recheck(cookie).pipe(
              Effect.flatMap((sent) => as(Catalog.NodeHealthReport)(sent.json)),
            );
            assert.isNotEmpty(report.checks);
            yield* answersProblem(recheck(bob), 403);
            const owners = yield* send("/v1/orgs", {
              method: "POST",
              cookie,
              json: { name: "owners", budget: ADMIN.budget },
            }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
            const invite = yield* send("/v1/invites", {
              method: "POST",
              cookie,
              json: { scope: Access.orgScope(owners.id), roleId: Access.OWNER_ROLE_ID },
            }).pipe(Effect.flatMap((sent) => as(Access.InviteCreated)(sent.json)));
            yield* send("/v1/invites/accept", {
              method: "POST",
              json: { code: invite.code, username: "olive", password: PASSWORD },
            });
            const olive = yield* signIn(send, "olive");
            yield* answersProblem(recheck(olive), 403);
          }),
        ),
    );
  });

  describe("events", () => {
    it.effect("streams a project's operations only to callers who read its configuration", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          yield* inviteBob(send, cookie, Access.unitScope(first.id), Access.OWNER_ROLE_ID);
          const bob = yield* signIn(send, "bob");
          const path = `/v1/events?scope=project:${project.id}`;
          const opened = (as: string) =>
            Effect.flatMap(send(path, { cookie: as }), (sent) =>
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
      ),
    );

    it.effect("authorizes before replay: 401 without a credential, 403/404 for unseen scopes", () =>
      TestLifecycle.world(({ admin: _admin, org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          yield* answersProblem(send(`/v1/events?scope=org:${org}`), 401);
          yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          yield* answersProblem(send("/v1/events?scope=node", { cookie: bob }), 403);
          yield* answersProblem(send(`/v1/events?scope=org:org_${NOWHERE}`, { cookie: bob }), 404);
          yield* answersProblem(send("/v1/events?scope=nonsense", { cookie: bob }), 400);
          const bus = yield* EventBus;
          const before = yield* bus.subscriberCount;
          yield* answers(send("/v1/events?scope=me", { method: "HEAD", cookie: bob }), 200);
          const count = yield* bus.subscriberCount;
          assert.strictEqual(count, before, "a HEAD request leaves no subscription behind");
          const open = yield* send(`/v1/events?scope=org:${org}`, { cookie: bob });
          assert.strictEqual(open.status, 200);
          assert.strictEqual(open.headers["content-type"], "text/event-stream");
          const frames = yield* take(open, 1);
          assert.deepStrictEqual(frames, [": open"]);
        }),
      ),
    );

    it.effect(
      "advances snapshot cursors on catalog creates/updates and adopts new children live",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const orgStream = yield* send(`/v1/events?scope=org:${org}`, { cookie });
            const live = yield* watch(orgStream);
            const openedFrame = yield* live.next;
            assert.strictEqual(openedFrame, ": open");

            const project = yield* send(`/v1/orgs/${org}/projects`, {
              method: "POST",
              cookie,
              json: PROJECT,
            }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
            const createdProjectFrame = yield* live.next;
            assert.strictEqual(typeOf(createdProjectFrame), "resource.changed");
            assert.include(createdProjectFrame, project.id);
            // The organisation's History records the project's creation in the same commit.
            const createdProjectEntryFrame = yield* live.next;
            assert.strictEqual(typeOf(createdProjectEntryFrame), "history.appended");

            const before = yield* send(`/v1/projects/${project.id}/units`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Catalog.UnitList)(sent.json)),
            );
            const unit = yield* send(`/v1/projects/${project.id}/units`, {
              method: "POST",
              cookie,
              json: { name: "lobby", kind: "game" },
            }).pipe(Effect.flatMap((sent) => asUnit(sent.json)));
            const after = yield* send(`/v1/projects/${project.id}/units`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Catalog.UnitList)(sent.json)),
            );
            assert.notStrictEqual(before.cursor, after.cursor);

            const createdUnitFrame = yield* live.next;
            assert.strictEqual(typeOf(createdUnitFrame), "resource.changed");
            assert.include(createdUnitFrame, unit.id);
            // The server's History records its creation in the same commit.
            const createdEntryFrame = yield* live.next;
            assert.strictEqual(typeOf(createdEntryFrame), "history.appended");

            yield* send(`/v1/units/${unit.id}`, {
              method: "PATCH",
              cookie,
              json: { name: "hub", revision: 1 },
            });
            const updatedUnitFrame = yield* live.next;
            assert.strictEqual(typeOf(updatedUnitFrame), "resource.changed");
            assert.include(updatedUnitFrame, unit.id);

            // Replaying from the snapshot before unit creation recovers the created & updated events.
            const replayedSent = yield* send(
              `/v1/events?scope=project:${project.id}&after=${before.cursor}`,
              { cookie },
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
        ),
    );

    it.effect("never leaks another organisation's resourceId on capabilities.invalidated", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          const bobMe = yield* send("/v1/me", { cookie: bob }).pipe(
            Effect.flatMap((sent) => as(Access.Me)(sent.json)),
          );
          const otherOrg = yield* send("/v1/orgs", {
            method: "POST",
            cookie,
            json: { name: "other", budget: ADMIN.budget },
          }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
          const hiddenProject = yield* send(`/v1/orgs/${otherOrg.id}/projects`, {
            method: "POST",
            cookie,
            json: { name: "secret-project" },
          }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));

          const bobStream = yield* send("/v1/events?scope=me", { cookie: bob });
          const live = yield* watch(bobStream);
          const openedFrame = yield* live.next;
          assert.strictEqual(openedFrame, ": open");

          // Another organisation's rights change is none of Bob's business: not even its timing.
          yield* answers(
            send(`/v1/projects/${hiddenProject.id}`, { method: "DELETE", cookie }),
            204,
          );
          // Bob's own rights change is the next thing his stream says.
          yield* send(`/v1/memberships/${membership.id}`, {
            method: "PATCH",
            cookie,
            json: { roleId: Access.OPERATOR_ROLE_ID },
          });
          const invalidated = yield* live.next;
          assert.strictEqual(typeOf(invalidated), "capabilities.invalidated");
          assert.include(invalidated, bobMe.person.id);
          assert.notInclude(invalidated, hiddenProject.id);
          assert.notInclude(invalidated, otherOrg.id);
        }),
      ),
    );

    it.effect("lets a power-only role see its servers and stream them without reading config", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          const role = yield* send(`/v1/orgs/${org}/roles`, {
            method: "POST",
            cookie,
            json: {
              name: "Switcher",
              levels: {
                console: "none",
                power: "write",
                data: "none",
                config: "none",
                network: "none",
                access: "none",
                node: "none",
              },
            },
          }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
          yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
          const bob = yield* signIn(send, "bob");

          const listed = yield* send(`/v1/projects/${project.id}/units`, { cookie: bob }).pipe(
            Effect.flatMap((sent) => as(Catalog.UnitList)(sent.json)),
          );
          assert.deepStrictEqual(
            Arr.map(listed.units, (unit) => unit.name),
            ["first", "second"],
          );
          yield* answers(send(`/v1/units/${first.id}`, { cookie: bob }), 200);
          yield* answersProblem(send(`/v1/units/${first.id}/variables`, { cookie: bob }), 403);
          for (const scope of [`unit:${first.id}`, `project:${project.id}`]) {
            yield* answers(send(`/v1/events?scope=${scope}`, { method: "HEAD", cookie: bob }), 200);
          }
        }),
      ),
    );

    it.effect("never tells a one-project member about a sibling project's deletion", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project: visible } = yield* seed(send, cookie, org);
          const hidden = yield* send(`/v1/orgs/${org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "hidden" },
          }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
          yield* inviteBob(send, cookie, Access.projectScope(visible.id));
          const bob = yield* signIn(send, "bob");
          const opened = yield* send(`/v1/events?scope=org:${org}`, { cookie: bob });
          assert.strictEqual(opened.status, 200);
          const live = yield* watch(opened);
          const openedFrame = yield* live.next;
          assert.strictEqual(openedFrame, ": open");

          yield* answers(send(`/v1/projects/${hidden.id}`, { method: "DELETE", cookie }), 204);
          yield* send(`/v1/projects/${visible.id}`, {
            method: "PATCH",
            cookie,
            json: { name: "renamed", revision: visible.revision },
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
      ),
    );

    it.effect(
      "replays from the snapshot cursor, and a nonempty Last-Event-ID wins over ?after=",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project, first, second } = yield* seed(send, cookie, org);
            const snapshot = yield* send(`/v1/projects/${project.id}/units`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Catalog.UnitList)(sent.json)),
            );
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

            const foreignSent = yield* send(`/v1/events?scope=project:${project.id}&after=zzz:1`, {
              cookie,
            });
            const foreign = yield* take(foreignSent, 2);
            assert.strictEqual(typeOf(foreign[1] ?? ""), "reset");
            assert.include(foreign[1], "boot_epoch_mismatch");
          }),
        ),
    );

    it.effect("withholds queued events when the reader loses access before consuming them", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          const opened = yield* send(`/v1/events?scope=org:${org}`, { cookie: bob });
          yield* answers(
            send(`/v1/projects/${project.id}`, {
              method: "PATCH",
              cookie,
              json: { name: "queued", revision: project.revision },
            }),
            200,
          );
          yield* answers(
            send(`/v1/memberships/${membership.id}`, { method: "DELETE", cookie }),
            204,
          );
          const seen = yield* rest(opened);
          assert.deepStrictEqual(seen, [": open"]);
          yield* answersProblem(
            send(`/v1/events?scope=org:${org}&after=previous:1`, { cookie: bob }),
            404,
          );
        }),
      ),
    );

    it.effect("filters buffered backup events by the reader's reduced rights", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const restricted = yield* send(`/v1/orgs/${org}/roles`, {
            method: "POST",
            cookie,
            json: {
              name: "Power reader",
              levels: {
                console: "none",
                power: "read",
                data: "none",
                config: "none",
                network: "none",
                access: "none",
                node: "none",
              },
            },
          }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
          const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          const opened = yield* send(`/v1/events?scope=org:${org}`, { cookie: bob });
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
            send(`/v1/memberships/${membership.id}`, {
              method: "PATCH",
              cookie,
              json: { roleId: restricted.id },
            }),
            200,
          );
          const seen = yield* take(opened, 2);
          assert.deepStrictEqual(Arr.map(seen, typeOf), [": open", "capabilities.invalidated"]);
          assert.notInclude(Arr.join(seen, "\n"), backup);
        }),
      ),
    );

    it.effect("tells the reader on scope=me when their last membership goes", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          const me = yield* send("/v1/me", { cookie: bob }).pipe(
            Effect.flatMap((sent) => as(Access.Me)(sent.json)),
          );
          const opened = yield* send("/v1/events?scope=me", { cookie: bob });
          assert.strictEqual(opened.status, 200);
          yield* answers(
            send(`/v1/memberships/${membership.id}`, { method: "DELETE", cookie }),
            204,
          );
          const live = yield* watch(opened);
          const openedFrame = yield* live.next;
          assert.strictEqual(openedFrame, ": open");
          yield* TestClock.adjust("15 seconds");
          const next = yield* live.next;
          assert.strictEqual(typeOf(next), "capabilities.invalidated");
          assert.include(next, `person:${me.person.id}`);
          assert.isTrue(isCursor(idOf(next) ?? ""));
        }),
      ),
    );

    it.effect("still tells a deleted project to a member who keeps another one", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const makeProject = (name: string) =>
            send(`/v1/orgs/${org}/projects`, { method: "POST", cookie, json: { name } }).pipe(
              Effect.flatMap((sent) => as(Catalog.Project)(sent.json)),
            );
          const deleted = yield* makeProject("deleted");
          const retained = yield* makeProject("retained");
          const member = yield* inviteBob(send, cookie, Access.projectScope(deleted.id));
          const bob = yield* signIn(send, "bob");
          yield* answers(
            send("/v1/memberships", {
              method: "POST",
              cookie,
              json: {
                personId: member.person.id,
                scope: Access.projectScope(retained.id),
                roleId: Access.VIEWER_ROLE_ID,
              },
            }),
            201,
          );
          const opened = yield* send(`/v1/events?scope=org:${org}`, { cookie: bob });
          assert.strictEqual(opened.status, 200);
          yield* answers(send(`/v1/projects/${deleted.id}`, { method: "DELETE", cookie }), 204);
          yield* answers(
            send(`/v1/projects/${retained.id}`, {
              method: "PATCH",
              cookie,
              json: { name: "marker", revision: retained.revision },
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
          assert.deepStrictEqual(Arr.map(seen, typeOf), [
            "capabilities.invalidated",
            "resource.deleted",
            "history.appended",
            "resource.changed",
          ]);
          assert.include(seen[1], deleted.id);
        }),
      ),
    );

    it.effect("withholds queued events when the revocation overflows the reader's queue", () =>
      TestLifecycle.world(
        ({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project } = yield* seed(send, cookie, org);
            const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
            const bob = yield* signIn(send, "bob");
            const opened = yield* send(`/v1/events?scope=org:${org}`, { cookie: bob });
            assert.strictEqual(opened.status, 200);
            yield* answers(
              send(`/v1/projects/${project.id}`, {
                method: "PATCH",
                cookie,
                json: { name: "queued", revision: project.revision },
              }),
              200,
            );
            yield* answers(
              send(`/v1/memberships/${membership.id}`, { method: "DELETE", cookie }),
              204,
            );
            const seen = yield* rest(opened);
            assert.deepStrictEqual(seen, [": open"]);
          }),
        { ring: { subscriberBuffer: 1 } },
      ),
    );

    it.effect("withholds events framed before a revocation the paused reader has not pulled", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          const opened = yield* send(`/v1/events?scope=org:${org}`, { cookie: bob });
          const pull = yield* Stream.toPull(framesOf(opened));
          const openedFrames = yield* pull;
          assert.deepStrictEqual(openedFrames, [": open"]);
          yield* quiesced(
            answers(
              send(`/v1/projects/${project.id}`, {
                method: "PATCH",
                cookie,
                json: { name: "framed", revision: project.revision },
              }),
              200,
            ),
          );
          yield* answers(
            send(`/v1/memberships/${membership.id}`, { method: "DELETE", cookie }),
            204,
          );
          const seen = yield* restOf(pull);
          assert.deepStrictEqual(seen, []);
        }),
      ),
    );

    it.effect("withholds queued events while a durable revocation awaits publication", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          const opened = yield* send(`/v1/events?scope=org:${org}`, { cookie: bob });
          const pull = yield* Stream.toPull(framesOf(opened));
          const openedFrames = yield* pull;
          assert.deepStrictEqual(openedFrames, [": open"]);
          yield* answers(
            send(`/v1/projects/${project.id}`, {
              method: "PATCH",
              cookie,
              json: { name: "buffered", revision: project.revision },
            }),
            200,
          );
          const removal = yield* removeHeld(membership, Access.orgScope(org));
          const rest = yield* quiesced(pull.pipe(restOf, Effect.forkScoped));
          yield* removal.publish;
          const seen = yield* Fiber.join(rest);
          assert.deepStrictEqual(seen, []);
        }),
      ),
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
          const opened = yield* send(`/v1/events?scope=org:${org}`, { cookie: bob });
          const pull = yield* Stream.toPull(framesOf(opened));
          const openedFrames = yield* pull;
          assert.deepStrictEqual(openedFrames, [": open"]);
          yield* paused.arm(membership.person.id);
          yield* answers(
            send(`/v1/projects/${project.id}`, {
              method: "PATCH",
              cookie,
              json: { name: "read-under-old-rights", revision: project.revision },
            }),
            200,
          );
          yield* answers(
            send(`/v1/memberships/${membership.id}`, {
              method: "PATCH",
              cookie,
              json: { roleId: Access.OPERATOR_ROLE_ID },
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
          const opened = yield* send(`/v1/events?scope=org:${org}`, { cookie: bob });
          const pull = yield* Stream.toPull(framesOf(opened));
          const openedFrames = yield* pull;
          assert.deepStrictEqual(openedFrames, [": open"]);
          const passes = 5;
          yield* paused.arm(membership.person.id, passes);
          yield* answers(
            send(`/v1/projects/${project.id}`, {
              method: "PATCH",
              cookie,
              json: { name: "never-settled", revision: project.revision },
            }),
            200,
          );
          yield* answers(
            send(`/v1/memberships/${membership.id}`, {
              method: "PATCH",
              cookie,
              json: { roleId: Access.OPERATOR_ROLE_ID },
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

    it.effect("streams backup and network events only to callers who may read them", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          const role = yield* send(`/v1/orgs/${org}/roles`, {
            method: "POST",
            cookie,
            json: {
              name: "Watcher",
              levels: {
                console: "none",
                power: "read",
                data: "none",
                config: "none",
                network: "none",
                access: "none",
                node: "none",
              },
            },
          }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
          const membership = yield* inviteBob(
            send,
            cookie,
            Access.projectScope(project.id),
            role.id,
          );
          const bob = yield* signIn(send, "bob");
          const opened = yield* send(`/v1/events?scope=project:${project.id}`, { cookie: bob });
          const stream = yield* watch(opened);
          const openFrame = yield* stream.next;
          assert.strictEqual(openFrame, ": open");

          const projectScope = Access.projectScope(project.id);
          const backup = yield* Ids.make("bak");
          const domain = yield* Ids.make("dom");
          const volume = yield* Ids.make("vol");
          const commits = yield* CommitCoordinator;
          /** A backup, a backup deletion, a domain change, then a volume change anyone sees. */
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
          ];
          const announce = Effect.flatMap(Clock.currentTimeMillis, (now) =>
            commits.commit(Effect.succeed({ result: undefined, events: drafts(now) })),
          );
          const untilVolume = Effect.gen(function* () {
            const seen: Array<string> = [];
            while (!Str.includes(volume)(seen.at(-1) ?? "")) {
              const next = yield* stream.next;
              seen.push(next);
            }
            return Arr.map(seen, typeOf);
          });

          // Network never reads below Read: REST lists domains to every member, and so does SSE.
          yield* answers(send(`/v1/units/${first.id}/domains`, { cookie: bob }), 200);
          yield* answersProblem(send(`/v1/projects/${project.id}/backups`, { cookie: bob }), 403);
          yield* announce;
          const hidden = yield* untilVolume;
          assert.deepStrictEqual(hidden, ["domain.changed", "resource.changed"]);

          yield* send(`/v1/memberships/${membership.id}`, {
            method: "PATCH",
            cookie,
            json: { roleId: Access.VIEWER_ROLE_ID },
          });
          const invalidated = yield* stream.next;
          assert.strictEqual(typeOf(invalidated), "capabilities.invalidated");
          yield* announce;
          const shown = yield* untilVolume;
          assert.deepStrictEqual(shown, [
            "backup.changed",
            "resource.deleted",
            "domain.changed",
            "resource.changed",
          ]);
        }),
      ),
    );

    it.effect(
      "closes at the credential's expiry after heartbeats and while a commit's publication is held",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const briefToken = (name: string) =>
              Effect.flatMap(Clock.currentTimeMillis, (now) =>
                send("/v1/me/tokens", {
                  method: "POST",
                  cookie,
                  json: {
                    name,
                    grants: [],
                    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 50_000)),
                  },
                }).pipe(Effect.flatMap((sent) => as(Created)(sent.json))),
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
              send(`/v1/projects/${project.id}`, {
                method: "PATCH",
                cookie,
                json: { name: "pending", revision: project.revision },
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
        ),
    );

    it.effect(
      "streams unit.metrics only where the unit is visible, with no id to move the cursor",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project, first } = yield* seed(send, cookie, org);
            const other = yield* send(`/v1/orgs/${org}/projects`, {
              method: "POST",
              cookie,
              json: { name: "elsewhere" },
            }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
            const mine = yield* send(`/v1/events?scope=project:${project.id}`, { cookie }).pipe(
              Effect.flatMap(watch),
            );
            const theirs = yield* send(`/v1/events?scope=project:${other.id}`, { cookie }).pipe(
              Effect.flatMap(watch),
            );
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

            yield* send(`/v1/units/${first.id}`, {
              method: "PATCH",
              cookie,
              json: { name: "renamed", revision: 1 },
            });
            const changed = yield* mine.next;
            assert.strictEqual(typeOf(changed), "resource.changed");
            assert.isDefined(idOf(changed));
            yield* send(`/v1/projects/${other.id}`, {
              method: "PATCH",
              cookie,
              json: { name: "still-elsewhere", revision: 1 },
            });
            const unrelated = yield* theirs.next;
            assert.strictEqual(typeOf(unrelated), "resource.changed");
            assert.notInclude(unrelated, first.id);
          }),
        ),
    );

    it.effect("tells a subscriber that fell behind to start over", () =>
      TestLifecycle.world(
        ({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project, first, second } = yield* seed(send, cookie, org);
            const stream = yield* send(`/v1/events?scope=project:${project.id}`, { cookie });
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
          }),
        { ring: { subscriberBuffer: 2 } },
      ),
    );

    it.effect(
      "accepts an invite to a power-only role and notifies token me streams of owner org grants",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const adminCookie = yield* signIn(send);

            // Custom power-only role (no member.list).
            const powerRole = yield* send(`/v1/orgs/${org}/roles`, {
              method: "POST",
              cookie: adminCookie,
              json: {
                name: "power-only",
                levels: {
                  console: "none",
                  power: "write",
                  data: "none",
                  config: "none",
                  network: "none",
                  access: "none",
                  node: "none",
                },
              },
            }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
            const org2 = yield* send("/v1/orgs", {
              method: "POST",
              cookie: adminCookie,
              json: {
                name: "second-org",
                budget: { cpuMillis: 2000, memoryMiB: 2048, diskMiB: 10_240 },
              },
            }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));

            // Sam views org2, then joins `org` with the power-only role.
            const firstInvite = yield* send("/v1/invites", {
              method: "POST",
              cookie: adminCookie,
              json: { scope: `org:${org2.id}`, roleId: Access.VIEWER_ROLE_ID },
            }).pipe(Effect.flatMap((sent) => as(Access.InviteCreated)(sent.json)));
            yield* send("/v1/invites/accept", {
              method: "POST",
              json: {
                code: firstInvite.code,
                username: "sam",
                password: PASSWORD,
              },
            });
            const samCookie = yield* signIn(send, "sam");

            const invite = yield* send("/v1/invites", {
              method: "POST",
              cookie: adminCookie,
              json: { scope: `org:${org}`, roleId: powerRole.id },
            }).pipe(Effect.flatMap((sent) => as(Access.InviteCreated)(sent.json)));
            const firstAccept = yield* send("/v1/me/invites/accept", {
              method: "POST",
              cookie: samCookie,
              json: { code: invite.code },
            });
            assert.strictEqual(firstAccept.status, 201);

            // Sam's token is granted org2 only, yet Sam joining org3 turns its answers there from
            // deny to ask: its `me` stream is told.
            const org3 = yield* send("/v1/orgs", {
              method: "POST",
              cookie: adminCookie,
              json: {
                name: "third-org",
                budget: { cpuMillis: 2000, memoryMiB: 2048, diskMiB: 10_240 },
              },
            }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
            const token = yield* send("/v1/me/tokens", {
              method: "POST",
              cookie: samCookie,
              json: {
                name: "sam-bot",
                grants: [{ scope: `org:${org2.id}`, roleId: Access.VIEWER_ROLE_ID }],
              },
            }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
            const meStream = yield* send("/v1/events?scope=me", { bearer: token.secret }).pipe(
              Effect.flatMap(watch),
            );
            const openFrame = yield* meStream.next;
            assert.strictEqual(openFrame, ": open");
            const membership = yield* as(Access.Membership)(firstAccept.json);
            yield* send("/v1/memberships", {
              method: "POST",
              cookie: adminCookie,
              json: {
                personId: membership.person.id,
                scope: `org:${org3.id}`,
                roleId: Access.OPERATOR_ROLE_ID,
              },
            });
            const frame = yield* meStream.next;
            assert.strictEqual(typeOf(frame), "capabilities.invalidated");
          }),
        ),
    );

    it.effect(
      "invalidates both sides' streams when a share is revoked, its scope deleted, or its org deleted",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const adminCookie = yield* signIn(send);
            const other = yield* send("/v1/orgs", {
              method: "POST",
              cookie: adminCookie,
              json: { name: "receiver-org", budget: ADMIN.budget },
            }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
            const third = yield* send("/v1/orgs", {
              method: "POST",
              cookie: adminCookie,
              json: { name: "ephemeral-org", budget: ADMIN.budget },
            }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));

            const sourceInvite = yield* send("/v1/invites", {
              method: "POST",
              cookie: adminCookie,
              json: { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
            }).pipe(Effect.flatMap((sent) => as(Access.InviteCreated)(sent.json)));
            yield* answers(
              send("/v1/invites/accept", {
                method: "POST",
                json: { code: sourceInvite.code, username: "srcview", password: PASSWORD },
              }),
              201,
            );
            const srcCookie = yield* signIn(send, "srcview");

            const recvInvite = yield* send("/v1/invites", {
              method: "POST",
              cookie: adminCookie,
              json: { scope: Access.orgScope(other.id), roleId: Access.VIEWER_ROLE_ID },
            }).pipe(Effect.flatMap((sent) => as(Access.InviteCreated)(sent.json)));
            yield* answers(
              send("/v1/invites/accept", {
                method: "POST",
                json: { code: recvInvite.code, username: "rcvview", password: PASSWORD },
              }),
              201,
            );
            const rcvCookie = yield* signIn(send, "rcvview");

            const project = yield* send(`/v1/orgs/${org}/projects`, {
              method: "POST",
              cookie: adminCookie,
              json: { name: "shared-proj" },
            }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
            const serverNamed = (name: string) =>
              send(`/v1/projects/${project.id}/units`, {
                method: "POST",
                cookie: adminCookie,
                json: { name, kind: "game" },
              }).pipe(Effect.flatMap((sent) => asUnit(sent.json)));
            const shared = yield* serverNamed("shared");
            const second = yield* serverNamed("second");

            const srcStream = yield* send(`/v1/events?scope=${Access.orgScope(org)}`, {
              cookie: srcCookie,
            }).pipe(Effect.flatMap(watch));
            const rcvStream = yield* send(`/v1/events?scope=${Access.orgScope(other.id)}`, {
              cookie: rcvCookie,
            }).pipe(Effect.flatMap(watch));
            const expectFrame = Effect.fn("Api.test.expectFrame")(function* (
              stream: { readonly next: Effect.Effect<string> },
              expected: string,
            ) {
              const raw = yield* stream.next;
              assert.strictEqual(expected === ": open" ? raw : typeOf(raw), expected);
            });

            yield* expectFrame(srcStream, ": open");
            yield* expectFrame(rcvStream, ": open");

            // Sharing, then revoking, tells both sides.
            const created = yield* send("/v1/shares", {
              method: "POST",
              cookie: adminCookie,
              json: { scope: Access.unitScope(shared.id), receivingOrgId: other.id },
            }).pipe(Effect.flatMap((sent) => as(Access.Share)(sent.json)));
            yield* expectFrame(srcStream, "capabilities.invalidated");
            yield* expectFrame(rcvStream, "capabilities.invalidated");

            yield* answers(
              send(`/v1/shares/${created.id}`, { method: "DELETE", cookie: adminCookie }),
              204,
            );
            yield* expectFrame(srcStream, "capabilities.invalidated");
            yield* expectFrame(rcvStream, "capabilities.invalidated");

            // Deleting the shared server tells the receiver.
            yield* answers(
              send("/v1/shares", {
                method: "POST",
                cookie: adminCookie,
                json: { scope: Access.unitScope(shared.id), receivingOrgId: other.id },
              }),
              201,
            );
            yield* expectFrame(srcStream, "capabilities.invalidated");
            yield* expectFrame(rcvStream, "capabilities.invalidated");

            yield* TestCatalog.retire(shared.id);
            const retired = [yield* srcStream.next, yield* srcStream.next].map(typeOf).toSorted();
            assert.deepStrictEqual(retired, ["capabilities.invalidated", "resource.deleted"]);
            yield* expectFrame(rcvStream, "capabilities.invalidated");

            // Deleting the receiving organisation tells the source.
            yield* answers(
              send("/v1/shares", {
                method: "POST",
                cookie: adminCookie,
                json: { scope: Access.unitScope(second.id), receivingOrgId: third.id },
              }),
              201,
            );
            yield* expectFrame(srcStream, "capabilities.invalidated");

            yield* answers(
              send(`/v1/orgs/${third.id}`, { method: "DELETE", cookie: adminCookie }),
              204,
            );
            yield* expectFrame(srcStream, "capabilities.invalidated");
          }),
        ),
    );
  });
});
