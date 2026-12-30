import { Access, Backups, Catalog, Events, History, Ids, Runtime } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import {
  alertChanged,
  nodeIdentityChanged,
  resourceDeleted,
} from "@alloco/core/events/EventDrafts.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";

import { NOWHERE } from "#access/TestAccess.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { recipeYaml } from "#recipes/TestRecipes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  answersProblem,
  bodyAs,
  elsewhere,
  inviteBob,
  isCursor,
  makeVolume,
  MiB,
  type Send,
  signIn,
  typeOf,
  watch,
  withAdmin,
  withSeed,
  mint,
} from "./TestHttp.ts";

const EVENTS = "/api/events?scope=all";

type Live = Effect.Success<ReturnType<typeof watch>>;
type Credential = { readonly cookie: string } | { readonly bearer: string };

const listen = Effect.fn("EventsStream.listen")(function* (
  send: Send,
  who: Credential,
  after?: string,
) {
  const url = after === undefined ? EVENTS : `${EVENTS}&after=${after}`;
  const live = yield* Effect.flatMap(send(url, who), watch);
  const opening = yield* live.next;
  assert.strictEqual(opening, ": open");
  return live;
});

const publish = (...events: ReadonlyArray<Events.EventDraft>) =>
  CommitCoordinator.use((commits) => commits.commit(Effect.succeed({ result: undefined, events })));

/** Everyone signed in hears that the node was renamed, so it ends what a stream had to tell. */
const mark = publish(nodeIdentityChanged(0));

const untilMark = Effect.fn("EventsStream.untilMark")(function* (live: Live) {
  const frames: Array<string> = [];
  for (;;) {
    const frame = yield* live.next;
    if (frame.includes('"kind":"node_identity"')) return frames;
    frames.push(frame);
  }
});

const heard = (live: Live) => Effect.andThen(mark, untilMark(live));

const changed = (
  scope: Events.EventScope,
  resourceId: Ids.AnyId | null,
  kind: Events.ResourceKind,
): Events.EventDraft => ({
  type: "resource.changed",
  at: DateTime.makeUnsafe(0),
  scope,
  resourceId,
  revision: null,
  data: { kind },
});

const startFailed = (person: Ids.PersonId, unit: Ids.UnitId): Events.EventDraft => ({
  type: "unit.start.failed",
  at: DateTime.makeUnsafe(0),
  scope: `person:${person}`,
  resourceId: unit,
  revision: null,
  data: { reason: "it fell over", actor: `person:${person}` },
});

const idOf = (frame: string) => /^id: (.*)$/mu.exec(frame)?.[1];

const roleOf = (
  send: Send,
  cookie: string,
  org: Ids.OrgId,
  name: string,
  permissions: ReadonlyArray<Access.Permission>,
) => send.post(`/api/orgs/${org}/roles`, cookie, { name, permissions }).pipe(bodyAs(Access.Role));

const renameProject = (send: Send, cookie: string, project: Ids.ProjectId) =>
  answers(send.patch(`/api/projects/${project}`, cookie, { name: "renamed", revision: 1 }), 200);

layer(TestStore.platform, { buildPerTest: true })("events stream", (it) => {
  it.effect(
    "refuses a caller signed out, and what it does not know",
    withAdmin(function* ({ send, cookie }) {
      yield* answersProblem(send(EVENTS), 401);
      yield* answersProblem(send.get("/api/events", cookie), 400);
      yield* answersProblem(send.get(`${EVENTS}&stray=1`, cookie), 400);
    }),
  );

  it.effect(
    "brings each event only to those who may read what it is about",
    withSeed(function* ({ send, cookie, project, first, second }, { org }) {
      const other = yield* elsewhere(send, cookie);
      const world = yield* makeVolume(send, cookie, project.id, "world");
      yield* TestLifecycle.mount(first.id, world.id, "/world");
      const nothing = yield* roleOf(send, cookie, org, "Nothing", []);
      const settings = yield* roleOf(send, cookie, org, "Settings", ["settings.read"]);
      const join = Effect.fn(function* (name: string, scope: Access.Scope, role: Ids.RoleId) {
        yield* inviteBob(send, cookie, scope, role, name);
        const theirs = yield* signIn(send, name);
        return yield* listen(send, { cookie: theirs });
      });
      const readers = {
        admin: yield* listen(send, { cookie }),
        member: yield* join("mia", Access.orgScope(org), Access.VIEWER_ROLE_ID),
        settings: yield* join("sam", Access.orgScope(org), settings.id),
        nothing: yield* join("noa", Access.projectScope(project.id), nothing.id),
        server: yield* join("eve", Access.unitScope(first.id), Access.OWNER_ROLE_ID),
        stranger: yield* join("bob", Access.orgScope(other.org.id), Access.OWNER_ROLE_ID),
      };
      const { entries } = yield* send
        .get(`/api/history?scope=org:${org}&category=access`, cookie)
        .pipe(bodyAs(History.HistoryPage));
      const grant = entries[0]?.id ?? assert.fail("the grants are in history");

      const inOrg = Access.orgScope(org);
      const inProject = Access.projectScope(project.id);
      const onFirst = Access.unitScope(first.id);
      const at = DateTime.makeUnsafe(0);
      const backup = Ids.BackupId.make(`bak_${NOWHERE}`);
      const invite = Ids.InviteId.make(`inv_${NOWHERE}`);
      const entry = Ids.HistoryEntryId.make(`aud_${NOWHERE}`);
      const alert = {
        id: Ids.AlertId.make(`alr_${NOWHERE}`),
        kind: "backup_failed",
        state: "open",
        at: 0,
      } as const;
      const drafts: Record<string, Events.EventDraft> = {
        organisation: changed(inOrg, org, "organisation"),
        "new organisation": changed("node", other.org.id, "organisation"),
        project: changed(inProject, project.id, "project"),
        server: changed(onFirst, first.id, "unit"),
        "other server": changed(Access.unitScope(second.id), second.id, "unit"),
        volume: changed(inProject, world.id, "volume"),
        variables: changed(inProject, project.id, "variables"),
        build: changed(inProject, Ids.BuildId.make(`bld_${NOWHERE}`), "build"),
        operation: {
          type: "operation.changed",
          at,
          scope: inProject,
          resourceId: Ids.OperationId.make(`op_${NOWHERE}`),
          revision: null,
          data: { state: "running", currentStep: null, steps: [] },
        },
        "server alert": alertChanged({ ...alert, scope: onFirst }),
        "project alert": alertChanged({ ...alert, scope: inProject }),
        "deleted backup": resourceDeleted({
          scope: inProject,
          resourceId: backup,
          volumeId: world.id,
          now: 0,
        }),
        domain: {
          type: "domain.changed",
          at,
          scope: onFirst,
          resourceId: Ids.DomainClaimId.make(`dom_${NOWHERE}`),
          revision: 1,
          data: { hostname: "play.example.com", state: "active" },
        },
        "project history": {
          type: "history.appended",
          at,
          scope: inProject,
          resourceId: entry,
          revision: null,
          data: { entryId: entry },
        },
        "grant history": {
          type: "history.appended",
          at,
          scope: inOrg,
          resourceId: grant,
          revision: null,
          data: { entryId: grant },
        },
        invite: changed(inOrg, invite, "invites"),
        "invite to the node": changed("node", invite, "invites"),
        "node health": changed("node", null, "node_health"),
        "deleted server": resourceDeleted({ scope: inProject, resourceId: second.id, now: 0 }),
        "deleted project": resourceDeleted({ scope: inOrg, resourceId: project.id, now: 0 }),
        "rights in the organisation": {
          type: "rights.changed",
          at,
          scope: inOrg,
          resourceId: null,
          revision: null,
          data: {},
        },
        "rights on the node": {
          type: "rights.changed",
          at,
          scope: "node",
          resourceId: null,
          revision: null,
          data: {},
        },
      };

      const told: Record<string, ReadonlyArray<string>> = {};
      for (const [name, draft] of Object.entries(drafts)) {
        yield* publish(draft);
        yield* mark;
        const hearers: Array<string> = [];
        for (const [reader, live] of Object.entries(readers)) {
          const frames = yield* untilMark(live);
          if (frames.length > 0) hearers.push(reader);
        }
        told[name] = hearers;
      }
      assert.deepStrictEqual(told, {
        organisation: ["admin", "member", "settings", "nothing", "server"],
        "new organisation": ["admin", "stranger"],
        project: ["admin", "member", "settings", "nothing", "server"],
        server: ["admin", "member", "settings", "nothing", "server"],
        "other server": ["admin", "member", "settings", "nothing"],
        volume: ["admin", "member", "settings", "server"],
        variables: ["admin", "member", "settings"],
        build: ["admin", "member", "settings"],
        operation: ["admin", "member", "settings"],
        "server alert": ["admin", "member", "settings", "nothing", "server"],
        "project alert": ["admin", "member", "settings"],
        "deleted backup": ["admin", "member", "server"],
        domain: ["admin", "member", "settings", "nothing", "server"],
        "project history": ["admin", "member", "settings"],
        "grant history": ["admin", "member"],
        invite: ["admin", "member"],
        "invite to the node": ["admin"],
        "node health": ["admin"],
        "deleted server": ["admin", "member", "settings", "nothing"],
        "deleted project": ["admin", "member", "settings"],
        "rights in the organisation": ["admin", "member", "settings", "nothing", "server"],
        "rights on the node": ["admin"],
      });
    }),
  );

  it.effect(
    "tells a token only of the servers it reads",
    withSeed(function* ({ send, cookie, first }) {
      const other = yield* elsewhere(send, cookie);
      const joined = yield* inviteBob(
        send,
        cookie,
        Access.orgScope(other.org.id),
        Access.OWNER_ROLE_ID,
      );
      const bobId = joined.person.id;
      yield* send.post("/api/memberships", cookie, {
        personId: bobId,
        scope: Access.unitScope(first.id),
        roleId: Access.OWNER_ROLE_ID,
      });
      const bob = yield* signIn(send, "bob");
      const token = yield* mint(send, bob, [
        { scope: Access.orgScope(other.org.id), roleId: Access.VIEWER_ROLE_ID },
      ]);
      const asToken = yield* listen(send, { bearer: token.secret });
      const asBob = yield* listen(send, { cookie: bob });
      yield* answers(send.post(`/api/people/${bobId}/view`, cookie), 204);
      const asView = yield* listen(send, { cookie });

      yield* publish(
        startFailed(bobId, first.id),
        startFailed(bobId, other.unit.id),
        changed(`person:${bobId}`, null, "pins"),
      );
      yield* mark;
      const names = [first.id, other.unit.id, "pins"];
      const told = Effect.fnUntraced(function* (live: Live) {
        const frames = yield* untilMark(live);
        return Arr.map(frames, (frame) => names.find((name) => frame.includes(name)) ?? frame);
      });
      assert.deepStrictEqual(yield* told(asToken), [other.unit.id]);
      assert.deepStrictEqual(yield* told(asBob), names);
      assert.deepStrictEqual(yield* told(asView), names);
    }),
  );

  it.effect(
    "tells a member of a recipe only while their organisation allows it",
    withAdmin(function* ({ send, cookie }, { org }) {
      yield* inviteBob(send, cookie, Access.orgScope(org));
      const live = yield* listen(send, { cookie: yield* signIn(send, "bob") });
      const make = (slug: string) =>
        answers(
          send.post("/api/recipes", cookie, { slug, name: slug, yaml: recipeYaml(slug) }),
          201,
        );
      yield* make("allowed");
      assert.isNotEmpty(yield* heard(live));
      const { organisation } = yield* send
        .get(`/api/orgs/${org}`, cookie)
        .pipe(bodyAs(Access.OrganisationSnapshot));
      const policy = { recipesOnly: false, allowedRecipeIds: [], revision: organisation.revision };
      yield* answers(send.put(`/api/orgs/${org}/recipe-policy`, cookie, policy), 200);
      yield* heard(live);
      yield* make("refused");
      assert.isEmpty(yield* heard(live));
    }),
  );

  it.effect(
    "tells of a new project only whoever reaches it",
    withSeed(function* ({ send, cookie, first }, { org }) {
      yield* inviteBob(send, cookie, Access.unitScope(first.id));
      const theirs = yield* listen(send, { cookie: yield* signIn(send, "bob") });
      const ours = yield* listen(send, { cookie });
      const { id } = yield* send
        .post(`/api/orgs/${org}/projects`, cookie, { name: "hidden" })
        .pipe(bodyAs(Catalog.Project));
      const names = (live: Live) =>
        Effect.map(heard(live), (frames) => frames.some((frame) => frame.includes(id)));
      assert.deepStrictEqual([yield* names(ours), yield* names(theirs)], [true, false]);
    }),
  );

  it.effect(
    "brings events of a volume and its backups to whoever holds every server that uses it",
    withSeed(
      function* ({ send, cookie, project, first, second }, { admin }) {
        const shared = yield* makeVolume(send, cookie, project.id, "shared");
        yield* TestLifecycle.prepare(admin, shared.id);
        yield* TestLifecycle.mount(first.id, shared.id, "/shared");
        const onFirst = Access.unitScope(first.id);
        const invited = yield* inviteBob(send, cookie, onFirst, Access.HOST_ROLE_ID);
        const live = yield* listen(send, { cookie: yield* signIn(send, "bob") });
        const operations = yield* OperationRunner;
        const work = Effect.fn(function* () {
          const { volume } = yield* send
            .get(`/api/volumes/${shared.id}`, cookie)
            .pipe(bodyAs(Runtime.VolumeSnapshot));
          const cap = { capBytes: volume.capBytes + MiB, revision: volume.revision };
          yield* answers(send.patch(`/api/volumes/${shared.id}/cap`, cookie, cap), 200);
          const { operationId, backupId } = yield* send
            .post(`/api/volumes/${shared.id}/backups`, cookie)
            .pipe(bodyAs(Backups.BackupAccepted));
          yield* operations.awaitOperation(operationId);
          yield* answers(send.delete(`/api/backups/${backupId}`, cookie), 204);
          const frames = yield* heard(live);
          return Arr.dedupe(
            Arr.map(
              Arr.filter(frames, (frame) => frame.includes(shared.id) || frame.includes(backupId)),
              typeOf,
            ),
          );
        });

        const all = ["resource.changed", "backup.changed", "resource.deleted"];
        assert.includeMembers(yield* work(), all, "its only server");
        yield* TestLifecycle.mount(second.id, shared.id, "/shared");
        assert.deepStrictEqual(yield* work(), []);
        yield* send.post("/api/memberships", cookie, {
          personId: invited.person.id,
          scope: Access.unitScope(second.id),
          roleId: Access.HOST_ROLE_ID,
        });
        assert.includeMembers(yield* work(), all, "both servers");
      },
      { helpers: () => Effect.succeed({ exitCode: 0, logs: "" }) },
    ),
  );

  it.effect(
    "brings a server's metrics to its readers only, with no ID to resume from",
    withSeed(function* ({ send, cookie, first }) {
      const other = yield* elsewhere(send, cookie);
      yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
      const theirs = yield* listen(send, { cookie: yield* signIn(send, "bob") });
      const ours = yield* listen(send, { cookie });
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
      yield* mark;
      const frames = yield* untilMark(ours);
      assert.deepStrictEqual(Arr.map(frames, typeOf), ["unit.metrics"]);
      assert.isUndefined(idOf(frames[0] ?? ""));
      assert.isEmpty(yield* untilMark(theirs));
    }),
  );

  it.effect(
    "follows what a caller joins, and withholds what waited when they lose it",
    withSeed(function* ({ send, cookie, project }, { org }) {
      const other = yield* elsewhere(send, cookie);
      const joined = yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
      const bob = yield* signIn(send, "bob");
      const live = yield* listen(send, { cookie: bob });
      const membership = yield* send
        .post("/api/memberships", cookie, {
          personId: joined.person.id,
          scope: Access.orgScope(org),
          roleId: Access.VIEWER_ROLE_ID,
        })
        .pipe(bodyAs(Access.Membership));
      yield* renameProject(send, cookie, project.id);
      const following = yield* heard(live);
      assert.include(Arr.map(following, typeOf), "capabilities.invalidated");
      assert.include(following.join("\n"), project.id);

      // This one pulls nothing yet: what is published before the loss is weighed after it.
      const opened = yield* send(EVENTS, { cookie: bob });
      yield* publish(changed(Access.projectScope(project.id), project.id, "project"));
      yield* answers(send.delete(`/api/memberships/${membership.id}`, cookie), 204);
      yield* mark;
      const late = yield* untilMark(yield* watch(opened));
      assert.deepStrictEqual(Arr.map(late, typeOf), [": open", "capabilities.invalidated"]);
      for (const id of [org, project.id, membership.id]) assert.notInclude(late.join("\n"), id);
    }),
  );

  it.effect(
    "withholds an event once a loss of rights is saved, though no event told of it yet",
    withSeed(function* ({ send, cookie, project }, { org }) {
      const { id } = yield* inviteBob(send, cookie, Access.orgScope(org));
      const live = yield* listen(send, { cookie: yield* signIn(send, "bob") });
      yield* renameProject(send, cookie, project.id);
      assert.include((yield* heard(live)).join("\n"), project.id);
      yield* TestStore.write(WriteSql.use((sql) => sql`DELETE FROM membership WHERE id = ${id}`));
      yield* publish(changed(Access.projectScope(project.id), project.id, "project"));
      assert.isEmpty(yield* heard(live));
    }),
  );

  it.effect(
    "tells both organisations as a server is shared, and as the share or the server ends",
    withSeed(function* ({ send, cookie, first }, { org }) {
      const other = yield* elsewhere(send, cookie);
      yield* inviteBob(send, cookie, Access.orgScope(org), Access.VIEWER_ROLE_ID, "bob");
      yield* inviteBob(send, cookie, Access.orgScope(other.org.id), Access.VIEWER_ROLE_ID, "eve");
      const bob = yield* signIn(send, "bob");
      const eve = yield* signIn(send, "eve");
      const giver = yield* listen(send, { cookie: bob });
      const receiver = yield* listen(send, { cookie: eve });
      const share = (unit: Ids.UnitId) =>
        send
          .post("/api/shares", cookie, {
            scope: Access.unitScope(unit),
            receivingOrgId: other.org.id,
          })
          .pipe(bodyAs(Access.Share));
      const told = Effect.fnUntraced(function* (live: Live) {
        const frames = yield* untilMark(live);
        return frames.some((frame) => typeOf(frame) === "capabilities.invalidated");
      });
      const bothTold = Effect.gen(function* () {
        yield* mark;
        return [yield* told(giver), yield* told(receiver)];
      });

      const shared = yield* share(first.id);
      assert.deepStrictEqual(yield* bothTold, [true, true]);
      yield* answers(send.delete(`/api/shares/${shared.id}`, cookie), 204);
      assert.deepStrictEqual(yield* bothTold, [true, true]);
      yield* share(first.id);
      yield* bothTold;
      yield* TestCatalog.retire(first.id);
      assert.deepStrictEqual(yield* bothTold, [true, true], "its server was deleted");
    }),
  );

  it.effect(
    "tells a signed-in admin as they start and stop seeing the node as someone",
    withAdmin(function* ({ send, cookie }, { org }) {
      const { person } = yield* inviteBob(send, cookie, Access.orgScope(org));
      const live = yield* listen(send, { cookie });
      yield* answers(send.post(`/api/people/${person.id}/view`, cookie), 204);
      assert.include(Arr.map(yield* heard(live), typeOf), "capabilities.invalidated");
      yield* answers(send.delete("/api/me/view", cookie), 204);
      assert.include(Arr.map(yield* heard(live), typeOf), "capabilities.invalidated");
    }),
  );

  it.effect(
    "resumes after a cursor, Last-Event-ID first, and starts over after one of another boot",
    withSeed(function* ({ send, cookie, first, second }) {
      const { cursor } = yield* send.get("/api/me", cookie).pipe(bodyAs(Access.Me));
      yield* TestCatalog.retire(first.id);
      yield* TestCatalog.retire(second.id);
      const deleted = Effect.fnUntraced(function* (live: Live) {
        const frames = yield* heard(live);
        return Arr.filter(frames, (frame) => typeOf(frame) === "resource.deleted");
      });
      const both = yield* deleted(yield* listen(send, { cookie }, cursor));
      assert.lengthOf(both, 2);
      assert.isTrue(both.every((frame) => isCursor(idOf(frame))));
      const opened = yield* send(`${EVENTS}&after=${cursor}`, {
        cookie,
        headers: { "last-event-id": idOf(both[0] ?? "") ?? "" },
      });
      assert.deepStrictEqual(yield* deleted(yield* watch(opened)), both.slice(1));

      const foreign = yield* listen(send, { cookie }, "zzz:1");
      const reset = yield* foreign.next;
      assert.strictEqual(typeOf(reset), "reset");
      assert.include(reset, "boot_epoch_mismatch");
    }),
  );

  it.effect(
    "starts a reader over that fell behind, from where it does not fall behind again",
    withSeed(
      function* ({ send, cookie, first, second }) {
        const { cursor } = yield* send.get("/api/me", cookie).pipe(bodyAs(Access.Me));
        yield* TestCatalog.retire(first.id);
        yield* TestCatalog.retire(second.id);
        const behind = yield* listen(send, { cookie }, cursor);
        const last = (yield* behind.rest).at(-1) ?? "";
        assert.strictEqual(typeOf(last), "reset");
        assert.include(last, "overflow");
        const live = yield* listen(send, { cookie }, idOf(last));
        yield* TestClock.adjust("15 seconds");
        assert.strictEqual(yield* live.next, ": ping");
      },
      { ring: { subscriberBuffer: 2 } },
    ),
  );

  it.effect(
    "stays open on heartbeats until its credential ends",
    withAdmin(function* ({ send, cookie }, { org }) {
      const now = yield* Clock.currentTimeMillis;
      const brief = yield* mint(send, cookie, [], {
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 50_000)),
      });
      const expiring = yield* listen(send, { bearer: brief.secret });
      yield* TestClock.adjust("50 seconds");
      assert.deepStrictEqual(yield* expiring.rest, Arr.replicate(": ping", 3));

      const { person } = yield* inviteBob(send, cookie, Access.orgScope(org));
      // Viewing as someone ends an hour after it starts, long before the session would.
      const viewing = yield* listen(send, { cookie });
      yield* answers(send.post(`/api/people/${person.id}/view`, cookie), 204);
      yield* TestClock.adjust("61 minutes");
      const seen = yield* viewing.rest;
      assert.strictEqual(seen.at(-1), ": ping");
      const bobs = yield* listen(send, { cookie: yield* signIn(send, "bob") });
      yield* answers(send.patch(`/api/people/${person.id}`, cookie, { disabled: true }), 200);
      assert.deepStrictEqual(yield* bobs.rest, []);
    }),
  );
});
