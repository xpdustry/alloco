import { Access, Catalog, type Ids } from "@alloco/contract";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { ADMIN } from "@alloco/server/access/TestAccess.ts";
import { as, refused } from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { booted, created as made, edited, IMAGE, type Node, setUp, unitOf } from "#TestNode.ts";

const PROCESS = { image: IMAGE, user: { uid: 1000, gid: 1000 } };

/** A server made in `projectId`, started after `startsAfter`. */
const created = (
  node: Node,
  projectId: Ids.ProjectId,
  name: string,
  startsAfter: ReadonlyArray<Ids.UnitId> = [],
) => made(node, { name, kind: "app", process: PROCESS, startsAfter }, projectId);

const startsAfterOf = (node: Node, unitId: Ids.UnitId) =>
  node.send(`/v1/units/${unitId}`, { cookie: node.cookie }).pipe(
    Effect.flatMap((sent) => as(Catalog.UnitSnapshot)(sent.json)),
    Effect.map((snapshot) => snapshot.unit.startsAfter),
  );

const projectIn = (node: Node, org: Ids.OrgId, name: string) =>
  node
    .send(`/v1/orgs/${org}/projects`, { method: "POST", cookie: node.cookie, json: { name } })
    .pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));

/** Asks `unit` to start after `startsAfter`, from the revision it was read at. */
const reorder = (node: Node, unit: Catalog.Unit, startsAfter: ReadonlyArray<Ids.UnitId>) =>
  node.send(`/v1/units/${unit.id}`, {
    method: "PATCH",
    cookie: node.cookie,
    json: { revision: unit.revision, startsAfter },
  });

layer(TestStore.platform, { buildPerTest: true })("labs/node/Start order", (it) => {
  it.effect("creates a server after one in another project of its organisation", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const proxies = yield* projectIn(node, node.org, "proxies");
        const proxy = yield* created(node, proxies.id, "proxy");
        const lobby = yield* created(node, node.project.id, "lobby", [proxy.id]);
        const order = yield* startsAfterOf(node, lobby.id);
        assert.deepStrictEqual(order, [proxy.id]);
      }),
    ),
  );

  it.effect("orders after a server shared from another organisation, and lets go of it", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const other = yield* node
          .send("/v1/orgs", {
            method: "POST",
            cookie: node.cookie,
            json: { name: "elsewhere", budget: ADMIN.budget },
          })
          .pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
        const theirs = yield* projectIn(node, other.id, "theirs");
        const auth = yield* created(node, theirs.id, "auth");
        const share = yield* node.send("/v1/shares", {
          method: "POST",
          cookie: node.cookie,
          json: { scope: Access.unitScope(auth.id), receivingOrgId: node.org },
        });
        assert.strictEqual(share.status, 201);

        const gateway = yield* created(node, node.project.id, "gateway", [auth.id]);
        const shared = yield* startsAfterOf(node, gateway.id);
        assert.deepStrictEqual(shared, [auth.id]);
        // The editor sends what it holds: the shared server kept, then dropped.
        yield* edited(node, gateway.id, { startsAfter: [auth.id] });
        yield* edited(node, gateway.id, { startsAfter: [] });
        const after = yield* startsAfterOf(node, gateway.id);
        assert.deepStrictEqual(after, []);
      }),
    ),
  );

  it.effect("stops waiting for a shared server once its own share is revoked", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const other = yield* node
          .send("/v1/orgs", {
            method: "POST",
            cookie: node.cookie,
            json: { name: "elsewhere", budget: ADMIN.budget },
          })
          .pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
        const theirs = yield* projectIn(node, other.id, "theirs");
        const shared = yield* Effect.forEach(
          ["auth", "cache"],
          (name) =>
            Effect.gen(function* () {
              const unit = yield* created(node, theirs.id, name);
              const sent = yield* node.send("/v1/shares", {
                method: "POST",
                cookie: node.cookie,
                json: { scope: Access.unitScope(unit.id), receivingOrgId: node.org },
              });
              const share = yield* as(Access.Share)(sent.json);
              return { unit, share };
            }),
          { concurrency: 1 },
        );
        const [auth] = shared;
        assert.isDefined(auth);
        const gateway = yield* created(node, node.project.id, "gateway", [auth.unit.id]);
        // The cache's share still stands; the auth server is no longer this organisation's to wait for.
        const revoked = yield* node.send(`/v1/shares/${auth.share.id}`, {
          method: "DELETE",
          cookie: node.cookie,
        });
        assert.strictEqual(revoked.status, 204);
        const sent = yield* node.send(`/v1/units/${gateway.id}/actions/start`, {
          method: "POST",
          cookie: node.cookie,
        });
        assert.strictEqual(sent.status, 200);
        const settled = yield* TestLifecycle.unitIs(
          gateway.id,
          (unit) => unit.state === "running" || unit.state === "waiting",
        );
        assert.strictEqual(settled.state, "running");
      }),
    ),
  );

  it.effect("lands at most one of two opposite orders sent at once, never a loop", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const a = yield* created(node, node.project.id, "a");
        const b = yield* created(node, node.project.id, "b");
        // Each edit names a revision it read before either edge existed.
        const sent = yield* Effect.all([reorder(node, a, [b.id]), reorder(node, b, [a.id])], {
          concurrency: "unbounded",
        });
        assert.deepStrictEqual(
          Arr.map(sent, (answer) => answer.status).toSorted((x, y) => x - y),
          [200, 422],
        );
        const edges = yield* TestAccess.select`
          SELECT unit_id, starts_after_unit_id FROM unit_dependency
          WHERE unit_id IN (${a.id}, ${b.id})
        `;
        assert.strictEqual(edges.length, 1);
      }),
    ),
  );

  it.effect("refuses an order that closes a loop, and takes it once the other edge goes", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const first = yield* created(node, node.project.id, "first");
        const other = yield* created(node, node.project.id, "other");
        yield* edited(node, first.id, { startsAfter: [other.id] });
        // Flipping first → other into other → first: sent first, the new edge closes a loop.
        const read = yield* unitOf(node, other.id);
        const looped = yield* refused(reorder(node, read, [first.id]), 422);
        assert.strictEqual(looped.code, "dependency_cycle");
        yield* edited(node, first.id, { startsAfter: [] });
        yield* edited(node, other.id, { startsAfter: [first.id] });
        assert.deepStrictEqual((yield* unitOf(node, first.id)).startsAfter, []);
        assert.deepStrictEqual((yield* unitOf(node, other.id)).startsAfter, [first.id]);
      }),
    ),
  );
});
