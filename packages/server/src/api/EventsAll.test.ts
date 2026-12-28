import { Access, Catalog, type Ids } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as TraceBudget from "@alloco/core/observability/TraceBudget.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import * as Tracer from "effect/Tracer";

import * as TestAccess from "#access/TestAccess.ts";
import { recipeYaml } from "#recipes/TestRecipes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  bodyAs,
  inviteBob,
  type Send,
  signIn,
  typeOf,
  watch,
  withAdmin,
  withApi,
} from "./TestHttp.ts";

type Live = Effect.Success<ReturnType<typeof watch>>;

const open = Effect.fn("EventsAll.open")(function* (send: Send, cookie: string) {
  const live = yield* Effect.flatMap(send.get("/v1/events?scope=all", cookie), watch);
  const first = yield* live.next;
  assert.strictEqual(first, ": open");
  return live;
});

const until = Effect.fn("EventsAll.until")(function* (live: Live, type: string, needle: string) {
  const seen: Array<string> = [];
  const found = (frame: string) => typeOf(frame) === type && Str.includes(needle)(frame);
  while (!found(seen.at(-1) ?? "")) {
    const next = yield* live.next.pipe(Effect.timeout(Duration.seconds(10)), Effect.orDie);
    seen.push(next);
  }
  return seen;
});

const makeOrg = (send: Send, cookie: string, name: string) =>
  send
    .post("/v1/orgs", cookie, { name, budget: TestAccess.ADMIN.budget })
    .pipe(bodyAs(Access.Organisation));

const makeProject = (send: Send, cookie: string, org: Ids.OrgId, name: string) =>
  send.post(`/v1/orgs/${org}/projects`, cookie, { name }).pipe(bodyAs(Catalog.Project));

const makeRecipe = (send: Send, cookie: string, slug: string) =>
  send
    .post("/v1/recipes", cookie, { slug, name: slug, yaml: recipeYaml(slug) })
    .pipe(bodyAs(Catalog.Recipe));

const grant = Effect.fn("EventsAll.grant")(function* (
  send: Send,
  cookie: string,
  person: Ids.PersonId,
  org: Ids.OrgId,
) {
  return yield* send
    .post("/v1/memberships", cookie, {
      personId: person,
      roleId: Access.VIEWER_ROLE_ID,
      scope: Access.orgScope(org),
    })
    .pipe(bodyAs(Access.Membership));
});

layer(TestStore.platform, { buildPerTest: true })("events of every organisation", (it) => {
  it.effect(
    "opens a busy node in one trace",
    withAdmin(function* ({ send, cookie }, { org }) {
      const projects = yield* Effect.forEach(
        Arr.range(1, 18),
        (i) => TestAccess.project(org, `games${i}`),
        { concurrency: 1 },
      );
      for (let i = 0; i < 45; i++) {
        const project = Arr.getUnsafe(projects, i % projects.length);
        const unit = yield* TestAccess.unit(project, `game${i}`);
        if (i < 40) yield* TestAccess.volume(project, `vol${i}`, [unit]);
      }
      const splits: Array<TraceBudget.Split> = [];
      const names: Array<string> = [];
      const tracer = TraceBudget.wrap(
        Tracer.make({
          span(options) {
            names.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        }),
        { onSplit: (split) => splits.push(split) },
      );
      yield* open(send, cookie).pipe(Effect.withSpan("request"), Effect.withTracer(tracer));
      assert.include(names, "EventsStream.visible");
      assert.include(names, "EventsStream.readsOf");
      assert.notInclude(names, "PrincipalLoader.resolveFacts");
      assert.isEmpty(splits);
    }),
  );

  it.effect(
    "refuses someone signed out",
    withApi(function* ({ send }) {
      yield* answersProblem(send("/v1/events?scope=all"), 401);
    }),
  );

  it.effect(
    "tells of several organisations on one stream, and never of one the caller is not in",
    withAdmin(function* ({ send, cookie }, { org }) {
      const second = yield* makeOrg(send, cookie, "second");
      const hidden = yield* makeOrg(send, cookie, "hidden");
      yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      const me = yield* send.get("/v1/me", bob).pipe(bodyAs(Access.Me));
      yield* grant(send, cookie, me.person.id, second.id);
      const live = yield* open(send, bob);

      const secret = yield* makeProject(send, cookie, hidden.id, "secret");
      const near = yield* makeProject(send, cookie, org, "near");
      const far = yield* makeProject(send, cookie, second.id, "far");
      const seen = [
        ...(yield* until(live, "resource.changed", near.id)),
        ...(yield* until(live, "resource.changed", far.id)),
      ];
      assert.isFalse(
        Arr.some(seen, (frame) => frame.includes(secret.id) || frame.includes(hidden.id)),
      );
    }),
  );

  it.effect(
    "stays open without an organisation, and follows one the caller joins and then loses",
    withAdmin(function* ({ send, cookie }, { org }) {
      const first = yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      const me = yield* send.get("/v1/me", bob).pipe(bodyAs(Access.Me));
      yield* answers(send.delete(`/v1/memberships/${first.id}`, cookie), 204);
      const live = yield* open(send, bob);

      const membership = yield* grant(send, cookie, me.person.id, org);
      yield* until(live, "capabilities.invalidated", me.person.id);
      const joined = yield* makeProject(send, cookie, org, "joined");
      yield* until(live, "resource.changed", joined.id);

      yield* answers(send.delete(`/v1/memberships/${membership.id}`, cookie), 204);
      yield* until(live, "capabilities.invalidated", me.person.id);
      const after = yield* makeProject(send, cookie, org, "after");
      const other = yield* makeOrg(send, cookie, "other");
      yield* grant(send, cookie, me.person.id, other.id);
      const elsewhere = yield* makeProject(send, cookie, other.id, "elsewhere");
      const seen = yield* until(live, "resource.changed", elsewhere.id);
      assert.isFalse(Arr.some(seen, Str.includes(after.id)));
    }),
  );

  it.effect(
    "tells whoever sees every organisation of a new one, and then of what happens in it",
    withAdmin(function* ({ send, cookie }, { org }) {
      yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      const admins = yield* open(send, cookie);
      const bobs = yield* open(send, bob);

      const created = yield* makeOrg(send, cookie, "created");
      yield* until(admins, "resource.changed", created.id);
      const inside = yield* makeProject(send, cookie, created.id, "inside");
      yield* until(admins, "resource.changed", inside.id);

      const near = yield* makeProject(send, cookie, org, "near");
      const seen = yield* until(bobs, "resource.changed", near.id);
      assert.isFalse(Arr.some(seen, Str.includes(created.id)));
    }),
  );

  it.effect(
    "tells all members when the node is renamed, only node readers when its health changes",
    withAdmin(function* ({ send, cookie }, { org }) {
      yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      const admins = yield* open(send, cookie);
      const bobs = yield* open(send, bob);

      const commits = yield* CommitCoordinator;
      const now = yield* Clock.currentTimeMillis;
      const checked = resourceChanged({
        scope: "node",
        resourceId: null,
        revision: null,
        kind: "node_health",
        now,
      });
      yield* commits.commit(Effect.succeed({ result: undefined, events: [checked] }));
      yield* until(admins, "resource.changed", "node_health");

      yield* answers(
        send.patch("/v1/system/settings", cookie, { revision: 1, nodeName: "eu-2" }),
        200,
      );
      const seen = yield* until(bobs, "resource.changed", "node_identity");
      assert.isFalse(Arr.some(seen, Str.includes("node_health")));
    }),
  );

  it.effect(
    "tells of removed invites only to whoever may read the members of their organisation or the node",
    withAdmin(function* ({ send, cookie }, { org }) {
      const reader = yield* send
        .post(`/v1/orgs/${org}/roles`, cookie, { name: "Reader", permissions: ["settings.read"] })
        .pipe(bodyAs(Access.Role));
      yield* inviteBob(send, cookie, Access.orgScope(org), reader.id);
      const bob = yield* signIn(send, "bob");
      const admins = yield* open(send, cookie);
      const bobs = yield* open(send, bob);
      const finished = Effect.fn("EventsAll.finished")(function* (scope: Access.Scope) {
        const created = yield* send
          .post("/v1/invites", cookie, { scope, roleId: Access.VIEWER_ROLE_ID })
          .pipe(bodyAs(Access.InviteCreated));
        yield* answers(send.delete(`/v1/invites/${created.invite.id}`, cookie), 204);
        return created.invite.id;
      });

      const inOrg = yield* finished(Access.orgScope(org));
      yield* answers(send.delete(`/v1/orgs/${org}/invites/${inOrg}`, cookie), 204);
      const orgSeen = yield* until(admins, "resource.changed", `"kind":"invites"`);
      const onNode = yield* finished(Access.NODE_SCOPE);
      yield* answers(send.delete(`/v1/node/invites/${onNode}`, cookie), 204);
      const nodeSeen = yield* until(admins, "resource.changed", `"kind":"invites"`);

      const commits = yield* CommitCoordinator;
      const now = yield* Clock.currentTimeMillis;
      const mark = resourceChanged({
        scope: Access.orgScope(org),
        resourceId: org,
        revision: null,
        kind: "organisation",
        now,
      });
      yield* commits.commit(Effect.succeed({ result: undefined, events: [mark] }));
      const seen = yield* until(bobs, "resource.changed", `"kind":"organisation"`);
      assert.include(orgSeen.at(-1), `"scope":"org:${org}"`);
      assert.include(nodeSeen.at(-1), `"scope":"node"`);
      assert.isFalse(Arr.some(seen, Str.includes("invites")));
      assert.isFalse(Arr.some(seen, (frame) => frame.includes(inOrg) || frame.includes(onNode)));
    }),
  );

  it.effect(
    "tells a member of a recipe their organisation allows, until it is deleted",
    withAdmin(function* ({ send, cookie }, { org }) {
      yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      const bobs = yield* open(send, bob);

      const allowed = yield* makeRecipe(send, cookie, "allowed");
      yield* until(bobs, "resource.changed", allowed.id);
      yield* answers(send.delete(`/v1/recipes/${allowed.id}`, cookie), 204);
      yield* until(bobs, "resource.deleted", allowed.id);

      const { organisation } = yield* send
        .get(`/v1/orgs/${org}`, cookie)
        .pipe(bodyAs(Access.OrganisationSnapshot));
      const policy = { recipesOnly: false, allowedRecipeIds: [], revision: organisation.revision };
      yield* answers(send.put(`/v1/orgs/${org}/recipe-policy`, cookie, policy), 200);
      const refused = yield* makeRecipe(send, cookie, "refused");
      const near = yield* makeProject(send, cookie, org, "near");
      const seen = yield* until(bobs, "resource.changed", near.id);
      assert.isFalse(Arr.some(seen, Str.includes(refused.id)));
    }),
  );
});
