import { Access, Catalog, Ids } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import { KnownSecrets } from "@alloco/runtime/engine/KnownSecrets.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import { Organisations } from "#access/OrganisationService.ts";
import { Shares } from "#access/ShareService.ts";
import { join, NOWHERE, refusal, select, volume } from "#access/TestAccess.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Recipes } from "#recipes/RecipeService.ts";
import { recipeYaml } from "#recipes/TestRecipes.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";
import { SecretNotFound } from "#store/StoreErrors.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as AddressPool from "./AddressPool.ts";
import { Projects } from "./ProjectService.ts";
import * as ProjectsLayer from "./ProjectService.ts";
import * as ServerSecrets from "./ServerSecrets.ts";
import { catalogTest, retire } from "./TestCatalog.ts";
import { TestHostPorts } from "./TestHostPorts.ts";
import { Units } from "./UnitService.ts";
import { Variables } from "./VariableService.ts";

/** The call fails with `tag`: one line per refusal a test expects. */
const refused = <A, E extends { readonly _tag: string }, R>(
  call: Effect.Effect<A, E, R>,
  tag: E["_tag"],
) => Effect.map(refusal(call), (got) => assert.strictEqual(got, tag));

const decodeVersion = Schema.decodeUnknownEffect(Ids.SecretVersionId);
const isUnitLimits = Schema.is(Catalog.UnitLimits);

/** The least a server can be made from. */
const RECIPE_YAML = recipeYaml("ghcr.io/example/game:1");

layer(TestStore.platform, { buildPerTest: true })("catalog", (it) => {
  describe("catalog/Projects", () => {
    it.effect(
      "hands each project the first free /24 and takes it back on delete",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const one = yield* projects.create(admin, org, { name: "one" });
        const two = yield* projects.create(admin, org, { name: "two" });
        assert.strictEqual(one.subnet, "10.42.1.0/24");
        assert.strictEqual(two.subnet, "10.42.2.0/24");
        yield* refused(projects.create(admin, org, { name: "one" }), "Conflict");
        yield* projects.delete(admin, one.id);
        const three = yield* projects.create(admin, org, { name: "three" });
        assert.strictEqual(three.subnet, "10.42.1.0/24");
      }),
    );

    it.effect(
      "takes new subnets from a changed pool, and leaves the old projects' as they were",
      catalogTest(function* ({ admin, org }) {
        const before = yield* (yield* Projects).create(admin, org, { name: "before" });
        assert.strictEqual(before.subnet, "10.42.1.0/24");
        // The node restarted with ALLOCO_ADDRESS_POOL=10.43.0.0/16.
        const projects = yield* Effect.map(
          Layer.build(
            Layer.fresh(ProjectsLayer.layer).pipe(
              Layer.provide(Layer.succeed(AddressPool.AddressPool, { a: 10, b: 43 })),
            ),
          ),
          Context.get(Projects),
        );
        const after = yield* projects.create(admin, org, { name: "after" });
        assert.strictEqual(after.subnet, "10.43.1.0/24");
        const kept = yield* projects.get(admin, before.id);
        assert.strictEqual(kept.value.subnet, "10.42.1.0/24");
        const lobby = yield* (yield* Units).create(admin, after.id, {
          name: "lobby",
          kind: "game",
        });
        assert.strictEqual(lobby.bridgeIp, "10.43.1.2");
      }),
    );

    it.effect(
      "refuses a stale revision and a delete while units remain",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const project = yield* projects.create(admin, org, { name: "main" });
        const renamed = yield* projects.update(admin, project.id, {
          name: "primary",
          revision: 1,
        });
        assert.strictEqual(renamed.revision, 2);
        yield* refused(
          projects.update(admin, project.id, { name: "again", revision: 1 }),
          "Conflict",
        );
        yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
        yield* refused(projects.delete(admin, project.id), "Conflict");
      }),
    );
  });

  describe("catalog/Projects look", () => {
    it.effect(
      "keeps a look for every reader through renames until it is cleared",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const project = yield* projects.create(admin, org, { name: "main" });
        assert.isNull(project.look);
        const look = { icon: "hard drive", color: "violet" };
        yield* projects.update(admin, project.id, { name: "main", look, revision: 1 });
        yield* projects.update(admin, project.id, { name: "primary", revision: 2 });
        const listed = yield* projects.list(admin, org);
        assert.deepStrictEqual(listed.value[0]?.look, look);
        const cleared = yield* projects.update(admin, project.id, {
          name: "primary",
          look: null,
          revision: 3,
        });
        assert.isNull(cleared.look);
      }),
    );
  });

  describe("catalog/Projects history", () => {
    it.effect(
      "files a project's creation, rename and deletion under it",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const project = yield* projects.create(admin, org, { name: "main" });
        yield* projects.update(admin, project.id, { name: "primary", revision: 1 });
        // Saving the same name changes nothing worth a line.
        yield* projects.update(admin, project.id, { name: "primary", revision: 2 });
        yield* projects.delete(admin, project.id);
        const filed = yield* select`
            SELECT verb, organisation_id, project_id, unit_id, place, detail_json
            FROM history_entry WHERE verb LIKE 'project.%' ORDER BY at, seq
          `;
        const place = `project:${project.id}`;
        assert.deepStrictEqual(filed, [
          ["project.created", org, project.id, null, place, '{"name":"main"}'],
          ["project.renamed", org, project.id, null, place, '{"from":"main","to":"primary"}'],
          ["project.deleted", org, project.id, null, place, '{"name":"primary"}'],
        ]);
        const actors = yield* select`
            SELECT DISTINCT actor FROM history_entry WHERE verb LIKE 'project.%'
          `;
        assert.strictEqual(actors.length, 1);
        assert.notStrictEqual(actors[0]?.[0], "system");
      }),
    );
  });

  describe("catalog/Units", () => {
    it.effect(
      "gives every unit finite default limits and its own bridge address",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const project = yield* projects.create(admin, org, { name: "main" });
        const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
        const web = yield* units.create(admin, project.id, { name: "web", kind: "app" });
        assert.deepStrictEqual(lobby.limits, Catalog.DEFAULT_LIMITS);
        assert.strictEqual(lobby.bridgeIp, "10.42.1.2");
        assert.strictEqual(web.bridgeIp, "10.42.1.3");
        assert.strictEqual(lobby.wantedState, "stopped");
        const zero = { cpuMillis: 0, memoryMiB: 512, pidsLimit: 64 };
        yield* refused(
          units.create(admin, project.id, { name: "bad", kind: "app", limits: zero }),
          "Invalid",
        );
        const outOfBounds = [
          { cpuMillis: 9, memoryMiB: 512, pidsLimit: 64 },
          { cpuMillis: 100, memoryMiB: 5, pidsLimit: 64 },
          { cpuMillis: 100, memoryMiB: 512, pidsLimit: 4097 },
        ];
        for (const limits of outOfBounds) {
          yield* refused(
            units.create(admin, project.id, { name: "bad", kind: "app", limits }),
            "Invalid",
          );
        }
        const smallest = { cpuMillis: 10, memoryMiB: 6, pidsLimit: 1 };
        const tiny = yield* units.create(admin, project.id, {
          name: "tiny",
          kind: "app",
          limits: smallest,
        });
        assert.deepStrictEqual(tiny.limits, smallest);
        assert.isFalse(isUnitLimits({ ...smallest, pidsLimit: 4097 }));
      }),
    );

    it.effect(
      "orders starts within the project or across a share",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const organisations = yield* Organisations;
        const shares = yield* Shares;
        const project = yield* projects.create(admin, org, { name: "main" });
        const db = yield* units.create(admin, project.id, { name: "db", kind: "app" });
        const api = yield* units.create(admin, project.id, {
          name: "api",
          kind: "app",
          startsAfter: [db.id],
        });
        assert.deepStrictEqual(api.startsAfter, [db.id]);

        const other = yield* organisations.create(admin, {
          name: "friends",
          budget: { cpuMillis: 0, memoryMiB: 0, diskMiB: 0 },
        });
        const theirs = yield* projects.create(admin, other.id, { name: "shared" });
        const auth = yield* units.create(admin, theirs.id, { name: "auth", kind: "app" });
        const after = (name: string, startsAfter: ReadonlyArray<Ids.UnitId>) =>
          units.create(admin, project.id, { name, kind: "app", startsAfter });
        yield* refused(after("gateway", [db.id, auth.id]), "Invalid");
        yield* shares.create(admin, { scope: Access.unitScope(auth.id), receivingOrgId: org });
        const gateway = yield* after("gateway", [db.id, auth.id]);
        assert.deepStrictEqual([...gateway.startsAfter].sort(), [db.id, auth.id].sort());

        // Same organisation, another project: allowed when the caller sees the unit.
        const tools = yield* projects.create(admin, org, { name: "tools" });
        const cache = yield* units.create(admin, tools.id, { name: "cache", kind: "app" });
        const across = yield* after("worker", [cache.id]);
        assert.deepStrictEqual(across.startsAfter, [cache.id]);
        const lead = yield* join(
          admin,
          "lead",
          Access.projectScope(project.id),
          Access.OWNER_ROLE_ID,
        );
        const leadAfter = (startsAfter: ReadonlyArray<Ids.UnitId>) =>
          units.create(lead.principal, project.id, { name: "batch", kind: "app", startsAfter });
        const nowhere = Ids.UnitId.make(`unt_${NOWHERE}`);
        const unseen = yield* Effect.flip(leadAfter([cache.id]));
        const missing = yield* Effect.flip(leadAfter([nowhere]));
        assert.deepStrictEqual([unseen._tag, missing._tag], ["Invalid", "Invalid"]);
        if (unseen._tag === "Invalid" && missing._tag === "Invalid") {
          assert.strictEqual(
            Str.replace(cache.id, nowhere)(unseen.detail),
            missing.detail,
            "unseen and missing read the same",
          );
        }
      }),
    );

    it.effect(
      "renames a unit and nothing else through PATCH",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const project = yield* projects.create(admin, org, { name: "main" });
        const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
        yield* units.create(admin, project.id, { name: "hub", kind: "game" });
        const renamed = yield* units.update(admin, lobby.id, { name: "arena", revision: 1 });
        assert.deepStrictEqual(
          [renamed.name, renamed.revision, renamed.limits, renamed.wantedState],
          ["arena", 2, lobby.limits, lobby.wantedState],
        );
        yield* refused(units.update(admin, lobby.id, { name: "hub", revision: 2 }), "Conflict");
        yield* refused(units.update(admin, lobby.id, { name: "x", revision: 1 }), "Conflict");
      }),
    );

    it.effect(
      "lets whoever may delete a server do it, and leaves a tombstone",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const organisations = yield* Organisations;
        const shares = yield* Shares;
        const project = yield* projects.create(admin, org, { name: "main" });
        const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
        const bob = yield* join(admin, "bob", Access.unitScope(lobby.id), Access.OWNER_ROLE_ID);
        yield* units.update(bob.principal, lobby.id, {
          name: "lobby-1",
          revision: lobby.revision,
        });
        const authorizer = yield* Authorizer;
        const decided = yield* authorizer.evaluate(bob.principal, [
          { action: "unit.delete", targets: { unit: lobby.id } },
        ]);
        assert.strictEqual(decided.decisions[0]?.status, "allow", "an Owner on the server");
        const range = yield* organisations.addPortRange(admin, org, {
          fromPort: 31_000,
          toPort: 31_010,
        });
        yield* units.addPort(admin, lobby.id, {
          containerPort: 25565,
          protocol: "tcp",
          hostPort: 31_005,
        });
        yield* volume(project.id, "world", [lobby.id]);
        const file = yield* Ids.make("mfl");
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`
              INSERT INTO managed_file (id, unit_id, target, kind, content, created_at, updated_at)
              VALUES (${file}, ${lobby.id}, '/etc/motd', 'text', 'hi', 0, 0)
            `,
          ),
        );
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`
              INSERT INTO key_patch (unit_id, target, format, entries_json, created_at, updated_at)
              VALUES (${lobby.id}, '/server.properties', 'properties', '{}', 0, 0)
            `,
          ),
        );
        yield* refused(organisations.releasePortRange(admin, org, range.id), "Conflict");
        const friends = yield* organisations.create(admin, {
          name: "friends",
          budget: TestAccess.BUDGET,
        });
        const share = yield* shares.create(admin, {
          scope: Access.unitScope(lobby.id),
          receivingOrgId: friends.id,
        });

        yield* retire(lobby.id);
        yield* refused(units.get(admin, lobby.id), "NotFound");
        const rows =
          yield* select`SELECT name, deleted_at IS NOT NULL FROM unit WHERE id = ${lobby.id}`;
        assert.deepStrictEqual(rows, [["lobby-1", 1]]);
        const left = yield* select`
              SELECT (SELECT count(*) FROM unit_port WHERE unit_id = ${lobby.id}),
                (SELECT count(*) FROM mount WHERE unit_id = ${lobby.id}),
                (SELECT count(*) FROM managed_file WHERE unit_id = ${lobby.id}),
                (SELECT count(*) FROM key_patch WHERE unit_id = ${lobby.id}),
                (SELECT count(*) FROM share WHERE id = ${share.id} AND revoked_at IS NULL)
            `;
        assert.deepStrictEqual(left, [[0, 0, 0, 0, 0]], "a deleted server holds nothing");
        yield* organisations.releasePortRange(admin, org, range.id);
      }),
    );

    it.effect(
      "publishes host ports only from the organisation's free ranges",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const organisations = yield* Organisations;
        const project = yield* projects.create(admin, org, { name: "main" });
        const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
        const hub = yield* units.create(admin, project.id, { name: "hub", kind: "game" });
        const published = { containerPort: 6567, protocol: "udp", hostPort: 30_000 } as const;
        yield* refused(units.addPort(admin, lobby.id, published), "Conflict");
        yield* organisations.addPortRange(admin, org, { fromPort: 30_000, toPort: 30_100 });
        const port = yield* units.addPort(admin, lobby.id, published);
        assert.strictEqual(port.hostPort, 30_000);
        yield* refused(
          units.addPort(admin, lobby.id, { containerPort: 6567, protocol: "udp" }),
          "Conflict",
        );
        yield* refused(units.addPort(admin, hub.id, published), "Conflict");
        yield* units.removePort(admin, lobby.id, port.id);
        const moved = yield* units.addPort(admin, hub.id, published);
        assert.strictEqual(moved.unitId, hub.id);
        const listed = yield* units.ports(admin, hub.id);
        assert.deepStrictEqual(listed.value, [moved]);
      }),
    );

    it.effect(
      "stages a port a process on the host holds, but never one another server has",
      catalogTest(function* ({ admin, org }) {
        const project = yield* (yield* Projects).create(admin, org, { name: "main" });
        const units = yield* Units;
        const host = yield* TestHostPorts;
        const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
        yield* (yield* Organisations).addPortRange(admin, org, {
          fromPort: 30_000,
          toPort: 30_100,
        });
        yield* host.hold("tcp", 30_000);
        yield* host.hold("udp", 30_001);
        // A cutover: the old server still runs on the host while the stopped one is staged.
        const staged = yield* units.addPort(admin, lobby.id, {
          containerPort: 80,
          protocol: "tcp",
          hostPort: 30_000,
        });
        assert.strictEqual(staged.hostPort, 30_000);
        const other = yield* units.addPort(admin, lobby.id, {
          containerPort: 80,
          protocol: "udp",
          hostPort: 30_002,
        });
        const moved = yield* units.updatePort(admin, lobby.id, other.id, { hostPort: 30_001 });
        assert.strictEqual(moved.hostPort, 30_001);
        const already = yield* Effect.flip(
          units.addPort(admin, lobby.id, {
            containerPort: 81,
            protocol: "udp",
            hostPort: 30_001,
          }),
        );
        assert.strictEqual(
          already.message,
          "Port 30001/udp is published by another server. Choose another port.",
        );

        // A running server's next restart, or crash restart, must find a new port free.
        yield* host.hold("tcp", 30_003);
        const unpublished = yield* units.addPort(admin, lobby.id, {
          containerPort: 82,
          protocol: "tcp",
        });
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`UPDATE unit SET observed_state = 'running' WHERE id = ${lobby.id}`,
          ),
        );
        const outside =
          "Port 30003/tcp is in use by a process outside alloco. Choose another port.";
        const refusals = yield* Effect.forEach(
          [
            units.addPort(admin, lobby.id, {
              containerPort: 83,
              protocol: "tcp",
              hostPort: 30_003,
            }),
            units.updatePort(admin, lobby.id, unpublished.id, { hostPort: 30_003 }),
          ],
          Effect.flip,
          { concurrency: 1 },
        );
        assert.deepStrictEqual(
          Arr.map(refusals, (error) => error.message),
          [outside, outside],
        );
        const free = yield* units.updatePort(admin, lobby.id, unpublished.id, {
          hostPort: 30_004,
        });
        assert.strictEqual(free.hostPort, 30_004);
      }),
    );

    it.effect(
      "replaces an organisation's port ranges at once, never stranding a published port",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const organisations = yield* Organisations;
        const spans = (organisation: Access.Organisation) =>
          Arr.map(organisation.portRanges, (range) => [range.fromPort, range.toPort]);
        const setRanges = (ranges: ReadonlyArray<{ fromPort: number; toPort: number }>) =>
          Effect.flatMap(organisations.get(admin, org), ({ value }) =>
            organisations.setPortRanges(admin, org, { ranges, revision: value.revision }),
          );
        const conflict = (ranges: ReadonlyArray<{ fromPort: number; toPort: number }>) =>
          Effect.flip(setRanges(ranges));
        const project = yield* projects.create(admin, org, { name: "main" });
        const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });

        const whole = yield* setRanges([{ fromPort: 30_000, toPort: 30_099 }]);
        assert.deepStrictEqual(spans(whole), [[30_000, 30_099]]);
        yield* units.addPort(admin, lobby.id, {
          containerPort: 6567,
          protocol: "udp",
          hostPort: 30_010,
        });
        yield* units.addPort(admin, lobby.id, {
          containerPort: 25565,
          protocol: "tcp",
          hostPort: 30_090,
        });

        const split = yield* setRanges([
          { fromPort: 30_050, toPort: 30_099 },
          { fromPort: 30_000, toPort: 30_049 },
        ]);
        assert.deepStrictEqual(spans(split), [
          [30_000, 30_049],
          [30_050, 30_099],
        ]);
        const merged = yield* setRanges([{ fromPort: 30_000, toPort: 30_099 }]);
        assert.deepStrictEqual(spans(merged), [[30_000, 30_099]]);
        const grown = yield* setRanges([
          { fromPort: 30_000, toPort: 30_099 },
          { fromPort: 30_200, toPort: 30_210 },
        ]);
        assert.strictEqual(
          grown.portRanges[0]?.id,
          merged.portRanges[0]?.id,
          "a kept range keeps its id",
        );
        const shrunk = yield* setRanges([
          { fromPort: 30_000, toPort: 30_020 },
          { fromPort: 30_080, toPort: 30_099 },
        ]);
        assert.deepStrictEqual(spans(shrunk), [
          [30_000, 30_020],
          [30_080, 30_099],
        ]);

        const friends = yield* organisations.create(admin, {
          name: "friends",
          budget: TestAccess.BUDGET,
        });
        yield* organisations.addPortRange(admin, friends.id, {
          fromPort: 40_000,
          toPort: 40_010,
        });
        const refusals = yield* Effect.forEach(
          [
            [{ fromPort: 30_000, toPort: 30_020 }],
            [
              { fromPort: 30_000, toPort: 30_050 },
              { fromPort: 30_040, toPort: 30_099 },
            ],
            [
              { fromPort: 30_000, toPort: 30_099 },
              { fromPort: 40_005, toPort: 40_020 },
            ],
            [
              { fromPort: 30_000, toPort: 30_099 },
              { fromPort: 443, toPort: 443 },
            ],
            [{ fromPort: 30_099, toPort: 30_000 }],
          ],
          conflict,
          { concurrency: 1 },
        );
        assert.deepStrictEqual(
          Arr.map(refusals, (error) => (error._tag === "Conflict" ? error.detail : error._tag)),
          [
            "Servers still publish port 30090, outside the new ranges.",
            "Ports 30000-30050 and ports 30040-30099 overlap.",
            "Ports 40005-40020 overlap another organisation's range.",
            "Port 443 belongs to the node.",
            "The range ends before it starts.",
          ],
        );
        const { value: unchanged } = yield* organisations.get(admin, org);
        assert.deepStrictEqual(
          unchanged.portRanges,
          shrunk.portRanges,
          "a refusal changes nothing",
        );

        const ports = yield* units.ports(admin, lobby.id);
        yield* Effect.forEach(ports.value, (port) => units.removePort(admin, lobby.id, port.id), {
          concurrency: 1,
          discard: true,
        });
        const cleared = yield* setRanges([]);
        assert.deepStrictEqual(cleared.portRanges, []);
        const released = yield* select`
            SELECT count(*) FROM port_range
            WHERE organisation_id = ${org} AND released_at IS NOT NULL
          `;
        assert.isAbove(Number(released[0]?.[0]), 0, "unused ranges are released, not erased");
      }),
    );

    it.effect(
      "edits a published port in place, its domains still linked",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const organisations = yield* Organisations;
        const project = yield* projects.create(admin, org, { name: "main" });
        const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
        const hub = yield* units.create(admin, project.id, { name: "hub", kind: "game" });
        yield* organisations.addPortRange(admin, org, { fromPort: 31_000, toPort: 31_010 });
        const web = yield* units.addPort(admin, lobby.id, {
          containerPort: 8080,
          protocol: "tcp",
          http: true,
        });
        const domain = yield* Ids.make("dom");
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`
              INSERT INTO domain_claim (id, port_id, kind, hostname, verification_token,
                acme_state, created_at, updated_at)
              VALUES (${domain}, ${web.id}, 'http', 'map.example.org', ${"0".repeat(32)},
                'waiting_for_dns', 0, 0)
            `,
          ),
        );
        yield* units.addPort(admin, hub.id, {
          containerPort: 25565,
          protocol: "tcp",
          hostPort: 31_005,
        });

        const published = yield* units.updatePort(admin, lobby.id, web.id, { hostPort: 31_001 });
        assert.deepInclude(published, { id: web.id, hostPort: 31_001, http: true });
        const moved = yield* units.updatePort(admin, lobby.id, web.id, { hostPort: 31_002 });
        assert.strictEqual(moved.hostPort, 31_002);
        const refusedPorts = yield* Effect.forEach(
          [32_000, 31_005, 443],
          (hostPort) => Effect.flip(units.updatePort(admin, lobby.id, web.id, { hostPort })),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(
          Arr.map(refusedPorts, (error) => (error._tag === "Conflict" ? error.detail : error._tag)),
          [
            "Port 32000/tcp is outside the organisation's port ranges. Choose a port in an allowed range.",
            "Port 31005/tcp is published by another server. Choose another port.",
            "Port 443/tcp is reserved for the node. Choose another port.",
          ],
        );
        const internal = yield* units.updatePort(admin, lobby.id, web.id, { hostPort: null });
        assert.strictEqual(internal.hostPort, null);
        const udp = yield* units.addPort(admin, lobby.id, {
          containerPort: 6567,
          protocol: "udp",
        });
        const shared = yield* units.updatePort(admin, lobby.id, udp.id, { hostPort: 31_005 });
        assert.strictEqual(shared.hostPort, 31_005, "TCP and UDP may share a host port");
        yield* refused(units.updatePort(admin, hub.id, web.id, { hostPort: 31_003 }), "NotFound");

        const left = yield* select`
            SELECT d.port_id, (SELECT count(*) FROM port_claim WHERE port_id = ${web.id})
            FROM domain_claim d WHERE d.id = ${domain}
          `;
        assert.deepStrictEqual(left, [[web.id, 0]], "the domain stays on the same port");
      }),
    );

    it.effect(
      "holds a running server's published ports until it stops",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const organisations = yield* Organisations;
        const project = yield* projects.create(admin, org, { name: "main" });
        const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
        yield* organisations.addPortRange(admin, org, { fromPort: 31_000, toPort: 31_010 });
        const game = yield* units.addPort(admin, lobby.id, {
          containerPort: 6567,
          protocol: "udp",
          hostPort: 31_001,
        });
        const web = yield* units.addPort(admin, lobby.id, {
          containerPort: 8080,
          protocol: "tcp",
        });
        const observe = (state: string) =>
          TestStore.write(
            WriteSql.use(
              (sql) => sql`UPDATE unit SET observed_state = ${state} WHERE id = ${lobby.id}`,
            ),
          );
        const live = "Stop the server before changing or unpublishing a live public port.";
        const detailOf = (error: { readonly _tag: string; readonly detail?: string }) =>
          error._tag === "Conflict" ? error.detail : error._tag;

        for (const state of ["running", "starting", "stopping"]) {
          yield* observe(state);
          const refusals = yield* Effect.forEach(
            [
              units.updatePort(admin, lobby.id, game.id, { hostPort: 31_002 }),
              units.updatePort(admin, lobby.id, game.id, { hostPort: null }),
              units.removePort(admin, lobby.id, game.id),
            ],
            Effect.flip,
            { concurrency: 1 },
          );
          assert.deepStrictEqual(Arr.map(refusals, detailOf), [live, live, live], state);
        }
        const kept = yield* units.ports(admin, lobby.id);
        assert.deepStrictEqual(
          Arr.map(kept.value, (port) => port.hostPort),
          [31_001, null],
          "a refusal keeps the claim",
        );
        const published = yield* units.updatePort(admin, lobby.id, web.id, { hostPort: 31_003 });
        assert.strictEqual(published.hostPort, 31_003, "a new port waits for the next start");
        yield* units.updatePort(admin, lobby.id, game.id, { hostPort: 31_001 });

        yield* observe("stopped");
        const moved = yield* units.updatePort(admin, lobby.id, game.id, { hostPort: 31_002 });
        assert.strictEqual(moved.hostPort, 31_002);
        yield* units.removePort(admin, lobby.id, web.id);
        yield* observe("halted");
        const unpublished = yield* units.updatePort(admin, lobby.id, game.id, { hostPort: null });
        assert.strictEqual(unpublished.hostPort, null);
        yield* observe("running");
        yield* units.removePort(admin, lobby.id, game.id);
      }),
    );

    it.effect(
      "refuses a port range edit made against a stale organisation",
      catalogTest(function* ({ admin, org }) {
        const organisations = yield* Organisations;
        const revisionOf = Effect.map(organisations.get(admin, org), ({ value }) => value.revision);
        const stale = (revision: number) =>
          Effect.flatMap(
            Effect.flip(
              organisations.setPortRanges(admin, org, {
                ranges: [{ fromPort: 33_000, toPort: 33_010 }],
                revision,
              }),
            ),
            (error) =>
              Effect.sync(() =>
                assert.strictEqual(
                  error._tag === "Conflict" ? error.code : error._tag,
                  "stale_revision",
                ),
              ),
          );

        const opened = yield* revisionOf;
        const added = yield* organisations.addPortRange(admin, org, {
          fromPort: 32_000,
          toPort: 32_010,
        });
        yield* stale(opened);
        const afterAdd = yield* revisionOf;
        assert.isAbove(afterAdd, opened, "adding a range moves the revision");

        yield* organisations.releasePortRange(admin, org, added.id);
        yield* stale(afterAdd);
        const afterRelease = yield* revisionOf;
        assert.isAbove(afterRelease, afterAdd, "releasing a range moves the revision");

        const replaced = yield* organisations.setPortRanges(admin, org, {
          ranges: [{ fromPort: 32_100, toPort: 32_110 }],
          revision: afterRelease,
        });
        assert.isAbove(replaced.revision, afterRelease, "replacing ranges moves the revision");
        yield* stale(afterRelease);
        const same = yield* organisations.setPortRanges(admin, org, {
          ranges: [{ fromPort: 32_100, toPort: 32_110 }],
          revision: replaced.revision,
        });
        assert.strictEqual(same.revision, replaced.revision, "an unchanged set moves nothing");
        const { value: now } = yield* organisations.get(admin, org);
        assert.deepStrictEqual(
          Arr.map(now.portRanges, (range) => [range.fromPort, range.toPort]),
          [[32_100, 32_110]],
          "a stale edit changes nothing",
        );
      }),
    );

    it.effect(
      "never publishes the node's own port through a range that took it earlier",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const project = yield* projects.create(admin, org, { name: "main" });
        const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
        // Added while alloco listened elsewhere: `ALLOCO_PORT` moved into it since.
        const range = yield* Ids.make("rng");
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`
              INSERT INTO port_range (id, organisation_id, from_port, to_port, created_at)
              VALUES (${range}, ${org}, 4000, 4200, 0)
            `,
          ),
        );
        const node = {
          containerPort: 25565,
          protocol: "tcp",
          hostPort: TestAccess.ALLOCO_PORT,
        } as const;
        const refusedNode = yield* Effect.flip(units.addPort(admin, lobby.id, node));
        assert.deepInclude(refusedNode, {
          _tag: "Conflict",
          code: "port_unavailable",
          detail: `Port ${TestAccess.ALLOCO_PORT}/tcp is reserved for the node. Choose another port.`,
        });
        const beside = yield* units.addPort(admin, lobby.id, { ...node, hostPort: 4181 });
        assert.strictEqual(beside.hostPort, 4181);
      }),
    );
  });

  describe("recipes/Recipes", () => {
    // What making a server reads (`Parser.parse`) is what every write of a recipe checks.
    it.effect(
      "refuses YAML no server could be made from, on create and on update alike",
      catalogTest(function* ({ admin }) {
        const recipes = yield* Recipes;
        const recipe = yield* recipes.create(admin, {
          slug: "game",
          name: "Game",
          yaml: RECIPE_YAML,
        });
        const invalid = [
          "slug: game\nname: Game\nruntime: { image: 7, user: { uid: -1 } }\n",
          "not: [a, recipe\n",
          RECIPE_YAML.replace(
            "volumes:",
            "variables:\n  RCON: { secret: true, default: hunter2 }\nvolumes:",
          ),
          RECIPE_YAML.replace(
            "volumes:",
            'variables:\n  MOTD: { default: "${{ unescaped }}" }\nvolumes:',
          ),
        ];
        for (const yaml of invalid) {
          yield* refused(recipes.create(admin, { slug: "other", name: "Other", yaml }), "Invalid");
          yield* refused(
            recipes.update(admin, recipe.id, { yaml, revision: recipe.revision }),
            "Invalid",
          );
        }
        const listed = yield* recipes.list(admin);
        assert.deepStrictEqual(
          listed.value.map((each) => [each.slug, each.latestRevision.number, each.revision]),
          [["game", 1, 1]],
        );
      }),
    );

    it.effect(
      "appends immutable revisions and refuses a delete while units use it",
      catalogTest(function* ({ admin, org }) {
        const recipes = yield* Recipes;
        const projects = yield* Projects;
        const units = yield* Units;
        const recipe = yield* recipes.create(admin, {
          slug: "mindustry",
          name: "Mindustry",
          yaml: RECIPE_YAML,
        });
        assert.strictEqual(recipe.latestRevision.number, 1);
        const same = yield* recipes.update(admin, recipe.id, {
          yaml: RECIPE_YAML,
          revision: recipe.revision,
        });
        assert.strictEqual(same.latestRevision.id, recipe.latestRevision.id);
        const next = yield* recipes.update(admin, recipe.id, {
          yaml: `${RECIPE_YAML}# 2\n`,
          revision: same.revision,
        });
        assert.strictEqual(next.latestRevision.number, 2);
        assert.notStrictEqual(next.latestRevision.hash, recipe.latestRevision.hash);
        const renamed = yield* recipes.update(admin, recipe.id, {
          name: "Mindustry v7",
          revision: next.revision,
        });
        yield* recipes.update(admin, recipe.id, {
          yaml: `${RECIPE_YAML}# 3\n`,
          revision: renamed.revision,
        });
        const first = yield* recipes.revisions(admin, recipe.id, { limit: 2 });
        assert.deepStrictEqual(
          Arr.map(first.value.revisions, (revision) => revision.number),
          [3, 2],
        );
        assert.notProperty(first.value.revisions[0], "yaml", "a page leaves the YAML out");
        assert.strictEqual(first.value.nextBefore, first.value.revisions[1]?.id ?? null);
        const rest = yield* recipes.revisions(admin, recipe.id, {
          before: first.value.nextBefore ?? undefined,
          limit: 2,
        });
        assert.deepStrictEqual(
          Arr.map(rest.value.revisions, (revision) => revision.id),
          [recipe.latestRevision.id],
        );
        assert.strictEqual(rest.value.nextBefore, null);
        const second = first.value.revisions[1];
        if (second === undefined) return assert.fail("expected revision #2");
        const read = yield* recipes.revision(admin, recipe.id, second.id);
        assert.deepInclude(read.value, { number: 2, yaml: `${RECIPE_YAML}# 2\n` });

        const other = yield* recipes.create(admin, {
          slug: "other",
          name: "Other",
          yaml: recipeYaml("ghcr.io/example/other:1"),
        });
        yield* refused(recipes.revision(admin, other.id, second.id), "NotFound");
        const foreign = yield* recipes.revisions(admin, other.id, {
          before: second.id,
          limit: 2,
        });
        assert.deepStrictEqual(foreign.value.revisions, [], "a foreign cursor reads nothing");
        yield* recipes.delete(admin, other.id);

        const project = yield* projects.create(admin, org, { name: "main" });
        const bob = yield* join(
          admin,
          "bob",
          Access.projectScope(project.id),
          Access.OWNER_ROLE_ID,
        );
        yield* refused(
          recipes.create(bob.principal, { slug: "x", name: "X", yaml: RECIPE_YAML }),
          "Forbidden",
        );
        const readable = yield* recipes.list(bob.principal);
        assert.strictEqual(readable.value.length, 1);
        const lobby = yield* units.create(admin, project.id, {
          name: "lobby",
          kind: "game",
          recipeId: recipe.id,
        });
        const inUse = yield* Effect.flip(recipes.delete(admin, recipe.id));
        assert.strictEqual(
          inUse._tag === "Conflict" ? inUse.detail : inUse._tag,
          "1 unit still uses this recipe.",
        );
        yield* retire(lobby.id);
        yield* recipes.delete(admin, recipe.id);
        yield* refused(recipes.get(admin, recipe.id), "NotFound");
        yield* refused(recipes.revisions(admin, recipe.id, { limit: 50 }), "NotFound");
        yield* refused(recipes.revision(admin, recipe.id, second.id), "NotFound");
      }),
    );
  });

  describe("catalog/Variables", () => {
    it.effect(
      "notifies server readers about project names and built-in overrides without sending values",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const project = yield* projects.create(admin, org, { name: "main" });
        const unit = yield* (yield* Units).create(admin, project.id, {
          name: "game",
          kind: "game",
        });
        const live = yield* (yield* EventBus).subscribe({});
        yield* projects.update(admin, project.id, { name: "primary", revision: project.revision });
        yield* (yield* Variables).edit(admin, { kind: "project", id: project.id }, [
          { op: "set", key: "ALLOCO_PROJECT", kind: "secret", value: "private" },
        ]);
        const signals = yield* Queue.takeAll(live);
        const notices = Arr.flatMap(signals, (signal) =>
          signal._tag === "event" && signal.event.scope === Access.unitScope(unit.id)
            ? [signal.event.data]
            : [],
        );
        assert.deepStrictEqual(notices, [{ kind: "variables" }, { kind: "variables" }]);
      }),
    );

    it.effect(
      "seals secrets into scv_ versions and never reads them back",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const variables = yield* Variables;
        const secrets = yield* Secrets;
        const project = yield* projects.create(admin, org, { name: "main" });
        const owner = { kind: "project", id: project.id } as const;
        const written = yield* variables.edit(admin, owner, [
          { op: "set", key: "MODE", kind: "value", value: "survival" },
          { op: "set", key: "TOKEN", kind: "secret", value: "hunter2-but-longer" },
        ]);
        assert.deepStrictEqual(
          Arr.map(written, ({ key, kind, value: shown }) => [key, kind, shown]),
          [
            ["MODE", "value", "survival"],
            ["TOKEN", "secret", null],
          ],
        );
        const [row] =
          yield* select`SELECT value, secret_version_id FROM variable WHERE key = 'TOKEN'`;
        assert.strictEqual(row?.[0], null);
        const version = String(row?.[1]);
        assert.match(version, /^scv_/u);
        const [sealed] =
          yield* select`SELECT scope, envelope FROM secret_version WHERE id = ${version}`;
        assert.strictEqual(sealed?.[0], `org:${org}`);
        const envelope = sealed?.[1];
        assert.instanceOf(envelope, Uint8Array);
        assert.notInclude(new TextDecoder().decode(envelope), "hunter2");
        const versionId = yield* decodeVersion(version);
        const opened = yield* secrets.decryptVersion(versionId);
        assert.strictEqual(Redacted.value(opened), "hunter2-but-longer");

        const kept = yield* variables.edit(admin, owner, [
          { op: "keep", key: "TOKEN" },
          { op: "remove", key: "MODE" },
        ]);
        assert.deepStrictEqual(
          Arr.map(kept, (variable) => variable.key),
          ["TOKEN"],
        );
        const listed = yield* variables.list(admin, owner);
        assert.strictEqual(listed.value[0]?.value, null);
        yield* refused(variables.edit(admin, owner, [{ op: "keep", key: "MODE" }]), "Invalid");
        yield* refused(
          variables.edit(admin, owner, [
            { op: "remove", key: "TOKEN" },
            { op: "keep", key: "TOKEN" },
          ]),
          "Invalid",
        );
      }),
    );
  });

  describe("catalog/ServerSecrets", () => {
    it.effect(
      "follows the secrets of a server and its project, and says which cannot be masked",
      catalogTest(function* ({ admin, org }) {
        const variables = yield* Variables;
        const project = yield* (yield* Projects).create(admin, org, { name: "main" });
        const unit = yield* (yield* Units).create(admin, project.id, {
          name: "game",
          kind: "game",
        });
        const shared = { kind: "project", id: project.id } as const;
        const own = { kind: "unit", id: unit.id } as const;
        const secret = (key: string, value: string) =>
          ({ op: "set", key, kind: "secret", value }) as const;
        yield* variables.edit(admin, shared, [secret("TOKEN", "of-the-project")]);
        const edited = yield* variables.edit(admin, own, [
          secret("TOKEN", "of-the-server"),
          secret("PIN", "1234"),
          { op: "set", key: "MODE", kind: "value", value: "survival" },
        ]);
        assert.deepStrictEqual(
          Arr.map(edited, ({ key, unmasked }) => [key, unmasked]),
          [
            ["MODE", undefined],
            ["PIN", "short"],
            ["TOKEN", undefined],
          ],
        );
        const long = Array.from({ length: 12_000 }, (_, at) => `${at}+/`)
          .join("")
          .slice(0, 60_000);
        const filled = yield* variables.edit(admin, shared, [secret("BUNDLE", long)]);
        assert.deepStrictEqual(
          Arr.map(filled, ({ key, unmasked }) => [key, unmasked]),
          [
            ["BUNDLE", "long"],
            ["TOKEN", undefined],
          ],
        );
        yield* variables.edit(admin, shared, [
          { op: "remove", key: "BUNDLE", revision: filled[0]?.revision ?? 0 },
        ]);
        const listed = yield* variables.listUnit(admin, unit.id);
        assert.deepStrictEqual(listed.value.variables, edited);

        const context = yield* Layer.build(ServerSecrets.layer);
        const current = yield* Context.get(context, KnownSecrets).of(unit.id);
        const values = () => Arr.map(current(), Redacted.value).toSorted();
        assert.deepStrictEqual(values(), ["1234", "of-the-project", "of-the-server"]);
        const before = current();

        const settled = (expected: string) =>
          Effect.yieldNow.pipe(
            Effect.repeat({ until: () => values().includes(expected) }),
            Effect.andThen(Effect.sync(values)),
          );
        yield* variables.edit(admin, own, [secret("TOKEN", "replaced")]);
        const replaced = yield* settled("replaced");
        assert.deepStrictEqual(replaced, ["1234", "of-the-project", "replaced"]);
        assert.notStrictEqual(current(), before);
        yield* variables.edit(admin, shared, [secret("TOKEN", "replaced-too")]);
        const both = yield* settled("replaced-too");
        assert.deepStrictEqual(both, ["1234", "replaced", "replaced-too"]);
      }),
    );

    it.effect(
      "reads secrets again only when variables change or some could not be read, and forgets deleted servers",
      catalogTest(function* ({ admin, org }) {
        const units = yield* Units;
        const project = yield* (yield* Projects).create(admin, org, { name: "main" });
        const make = (name: string) => units.create(admin, project.id, { name, kind: "game" });
        const readDb = yield* ReadDb;
        const secrets = yield* Secrets;
        let reads = 0;
        let isBroken = false;
        const context = yield* Layer.build(ServerSecrets.layer).pipe(
          Effect.provideService(ReadDb, {
            ...readDb,
            read: (...given) => {
              reads += 1;
              return readDb.read(...given);
            },
          }),
          Effect.provideService(Secrets, {
            ...secrets,
            decryptVersion: (version) =>
              isBroken
                ? Effect.fail(SecretNotFound.make({ secretVersionId: version }))
                : secrets.decryptVersion(version),
          }),
        );
        const known = Context.get(context, KnownSecrets);
        const settled = Effect.repeat(Effect.yieldNow, { times: 200 });

        const plain = yield* make("plain");
        yield* known.of(plain.id);
        yield* known.of(plain.id);
        assert.strictEqual(reads, 1, "a server without secrets is known too");
        yield* units.update(admin, plain.id, { revision: plain.revision, name: "renamed" });
        yield* settled;
        assert.strictEqual(reads, 1, "a new name changes no secret");

        const own = { kind: "unit", id: plain.id } as const;
        isBroken = true;
        yield* (yield* Variables).edit(admin, own, [
          { op: "set", key: "TOKEN", kind: "secret", value: "s3cr3t-value" },
        ]);
        yield* settled;
        isBroken = false;
        const now = yield* known.of(plain.id);
        assert.deepStrictEqual(Arr.map(now(), Redacted.value), ["s3cr3t-value"]);

        const before = reads;
        yield* known.of(plain.id);
        assert.strictEqual(reads, before);
        yield* retire(plain.id);
        yield* settled;
        const gone = yield* known.of(plain.id);
        assert.deepStrictEqual(gone(), [], "a deleted server is forgotten");
      }),
    );
  });

  describe("catalog/Variables reveal", () => {
    it.effect(
      "reveals a secret to a person with secrets.manage, and records it",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const variables = yield* Variables;
        const project = yield* projects.create(admin, org, { name: "main" });
        const db = yield* units.create(admin, project.id, { name: "postgres", kind: "app" });
        const shared = { kind: "project", id: project.id } as const;
        const own = { kind: "unit", id: db.id } as const;
        yield* variables.edit(admin, shared, [
          { op: "set", key: "MODE", kind: "value", value: "survival" },
          { op: "set", key: "TOKEN", kind: "secret", value: "project-secret" },
        ]);
        yield* variables.edit(admin, own, [
          { op: "set", key: "POSTGRES_PASSWORD", kind: "secret", value: "hunter2-but-longer" },
        ]);

        const fromProject = yield* variables.reveal(admin, shared, "TOKEN");
        const fromUnit = yield* variables.reveal(admin, own, "POSTGRES_PASSWORD");
        assert.strictEqual(fromProject.value, "project-secret");
        assert.strictEqual(fromUnit.value, "hunter2-but-longer");

        const entries = yield* select`
            SELECT organisation_id, project_id, unit_id, verb, detail_json FROM history_entry
            WHERE verb = 'secret.revealed' ORDER BY at, unit_id
          `;
        assert.deepStrictEqual(
          Arr.map(entries, ([orgId, projectId, unitId, verb, detail]) => [
            orgId,
            projectId,
            unitId,
            verb,
            detail,
          ]),
          [
            [org, project.id, null, "secret.revealed", '{"key":"TOKEN"}'],
            [org, project.id, db.id, "secret.revealed", '{"key":"POSTGRES_PASSWORD"}'],
          ],
        );
        const listed = yield* variables.list(admin, own);
        assert.deepStrictEqual(
          Arr.map(listed.value, ({ key, value }) => [key, value]),
          [["POSTGRES_PASSWORD", null]],
        );
        yield* refused(variables.reveal(admin, shared, "MODE"), "NotFound");
        yield* refused(variables.reveal(admin, shared, "MISSING"), "NotFound");
        yield* refused(variables.reveal(admin, own, "TOKEN"), "NotFound");
      }),
    );

    it.effect(
      "reveals to a token holding secrets.manage, and to no one holding less",
      catalogTest(function* ({ admin, org }) {
        const projects = yield* Projects;
        const units = yield* Units;
        const variables = yield* Variables;
        const project = yield* projects.create(admin, org, { name: "main" });
        const app = yield* units.create(admin, project.id, { name: "app", kind: "app" });
        const db = yield* units.create(admin, project.id, { name: "postgres", kind: "app" });
        const scope = Access.projectScope(project.id);
        const own = { kind: "unit", id: db.id } as const;
        yield* variables.edit(admin, own, [
          { op: "set", key: "POSTGRES_PASSWORD", kind: "secret", value: "hunter2-but-longer" },
        ]);
        const viewer = yield* join(admin, "viewer", scope, Access.VIEWER_ROLE_ID);
        const operator = yield* join(admin, "operator", scope, Access.OPERATOR_ROLE_ID);
        const appOwner = yield* join(
          admin,
          "app-owner",
          Access.unitScope(app.id),
          Access.OWNER_ROLE_ID,
        );
        const operating = yield* TestAccess.agent(admin, [
          { scope, roleId: Access.OPERATOR_ROLE_ID },
        ]);
        const owning = yield* TestAccess.agent(admin, [{ scope, roleId: Access.OWNER_ROLE_ID }]);
        const reveal = (principal: Parameters<typeof variables.reveal>[0]) =>
          variables.reveal(principal, own, "POSTGRES_PASSWORD");
        const recorded = select`SELECT id FROM history_entry WHERE verb = 'secret.revealed'`;

        yield* refused(reveal(viewer.principal), "Forbidden");
        yield* refused(reveal(operator.principal), "Forbidden");
        // The Owner of another server does not see this one.
        yield* refused(reveal(appOwner.principal), "NotFound");
        yield* refused(reveal(operating), "Forbidden");
        const none = yield* recorded;
        assert.deepStrictEqual(none, [], "a refused reveal records nothing");
        const revealed = yield* reveal(owning);
        assert.strictEqual(revealed.value, "hunter2-but-longer");
        const one = yield* recorded;
        assert.lengthOf(one, 1);
      }),
    );
  });
});
