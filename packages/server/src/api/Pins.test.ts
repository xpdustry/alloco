/** A person's pins: kept in order, theirs alone, and shown to whoever views as them. */
import { Access, Catalog, Pins, SessionEndpoints } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  bodyAs,
  Created,
  done,
  inviteBob,
  type Send,
  signIn,
  withSeed,
} from "./TestHttp.ts";

const pinsOf = (send: Send, cookie: string) =>
  Effect.map(send.get("/v1/me/pins", cookie).pipe(bodyAs(Pins.PinList)), ({ projects, files }) => ({
    projects,
    files,
  }));

const set = (send: Send, cookie: string, pin: unknown, pinned: boolean) =>
  send("/v1/me/pins", { method: "PUT", cookie, json: { pin, pinned } });

const NONE = { projects: [], files: [] };

layer(TestStore.platform, { buildPerTest: true })("pins", (it) => {
  it.effect(
    "keeps what a person pinned, in order, for them alone",
    withSeed(function* ({ send, cookie, first, project }, { org }) {
      yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      const motd = { unitId: first.id, path: "/data/motd.txt" };
      const ops = { unitId: first.id, path: "/data/a.json" };
      assert.deepStrictEqual(yield* pinsOf(send, bob), NONE);

      // A Viewer arranges their own panel. Pinning twice keeps the first place.
      for (const pin of [{ projectId: project.id }, motd, ops, motd]) {
        yield* answers(set(send, bob, pin, true), 204);
      }
      const pinned = { projects: [project.id], files: [motd, ops] };
      assert.deepStrictEqual(yield* pinsOf(send, bob), pinned);
      const me = yield* send.get("/v1/me", bob).pipe(bodyAs(SessionEndpoints.MeSnapshot));
      assert.deepStrictEqual(me.pins, pinned);
      const token = yield* send
        .post("/v1/me/tokens", bob, {
          name: "agent",
          expiresAt: null,
          grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
        })
        .pipe(bodyAs(Created));
      const agent = yield* send("/v1/me", { bearer: token.secret }).pipe(
        bodyAs(SessionEndpoints.MeSnapshot),
      );
      assert.deepStrictEqual(agent.pins, NONE);
      assert.deepStrictEqual(agent.organisations, me.organisations);
      const elsewhere = yield* signIn(send, "bob");
      assert.deepStrictEqual(yield* pinsOf(send, elsewhere), pinned);
      assert.deepStrictEqual(yield* pinsOf(send, cookie), NONE);

      yield* answers(set(send, bob, motd, false), 204);
      yield* answers(set(send, bob, motd, false), 204);
      assert.deepStrictEqual(yield* pinsOf(send, bob), { projects: [project.id], files: [ops] });
    }),
  );

  it.effect(
    "drops the pins of a server and a project once they are deleted",
    withSeed(function* ({ send, cookie, first, second }, { org }) {
      const empty = yield* send
        .post(`/v1/orgs/${org}/projects`, cookie, { name: "empty" })
        .pipe(bodyAs(Catalog.Project));
      const kept = { unitId: second.id, path: "/data/motd.txt" };
      for (const pin of [{ projectId: empty.id }, { ...kept, unitId: first.id }, kept]) {
        yield* answers(set(send, cookie, pin, true), 204);
      }
      yield* answers(send.delete(`/v1/projects/${empty.id}`, cookie), 204);
      yield* done(send, cookie, send.delete(`/v1/units/${first.id}`, cookie));
      assert.deepStrictEqual(yield* pinsOf(send, cookie), { projects: [], files: [kept] });
    }),
  );

  it.effect(
    "shows whoever views as them their pins, and lets them change none",
    withSeed(function* ({ send, cookie, project }, { org }) {
      const { person } = yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      yield* answers(set(send, bob, { projectId: project.id }, true), 204);
      yield* answers(send.post(`/v1/people/${person.id}/view`, cookie), 204);
      const pinned = { projects: [project.id], files: [] };
      assert.deepStrictEqual(yield* pinsOf(send, cookie), pinned);
      const me = yield* send.get("/v1/me", cookie).pipe(bodyAs(SessionEndpoints.MeSnapshot));
      assert.deepStrictEqual(me.pins, pinned);
      yield* answersProblem(set(send, cookie, { projectId: project.id }, false), 403);
      assert.deepStrictEqual(yield* pinsOf(send, bob), pinned);
    }),
  );
});
