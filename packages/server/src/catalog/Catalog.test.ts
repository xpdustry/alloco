import { Access, Catalog, Ids } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import { Organisations } from "#access/Organisations.ts";
import { Shares } from "#access/Shares.ts";
import { join, NOWHERE, refusal, select, volume } from "#access/TestAccess.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Tokens } from "#access/Tokens.ts";
import { recipeYaml } from "#catalog/TestRecipes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { Secrets } from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import * as AddressPool from "./AddressPool.ts";
import { NodeHealth } from "./NodeHealth.ts";
import { Projects } from "./Projects.ts";
import * as ProjectsLayer from "./Projects.ts";
import { Recipes } from "./Recipes.ts";
import { retire, world } from "./TestCatalog.ts";
import { TestHostPorts } from "./TestHostPorts.ts";
import { Units } from "./Units.ts";
import { Variables } from "./Variables.ts";

/** The call fails with `tag`: one line per refusal a test expects. */
const refused = <A, E extends { readonly _tag: string }, R>(
  call: Effect.Effect<A, E, R>,
  tag: E["_tag"],
) => Effect.map(refusal(call), (got) => assert.strictEqual(got, tag));

const decodeVersion = Schema.decodeUnknownEffect(Ids.SecretVersionId);
const isUnitLimits = Schema.is(Catalog.UnitLimits);

/** Rows of zones built later, written as they will be. */
const writeRows = Effect.fn("writeRows")(function* (
  statement: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>,
) {
  const commits = yield* CommitCoordinator;
  yield* commits.commit(Effect.as(statement, { result: undefined }));
});

/** The least a server can be made from. */
const RECIPE_YAML = recipeYaml("ghcr.io/example/game:1");

layer(TestStore.platform, { buildPerTest: true })("catalog", (it) => {
  describe("catalog/Projects", () => {
    it.effect("hands each project the first free /24 and takes it back on delete", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
      ),
    );

    it.effect(
      "takes new subnets from a changed pool, and leaves the old projects' as they were",
      () =>
        world(({ admin, org }) =>
          Effect.gen(function* () {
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
          }).pipe(Effect.scoped),
        ),
    );

    it.effect("refuses a stale revision and a delete while units remain", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
      ),
    );
  });

  describe("catalog/Projects history", () => {
    it.effect("files a project's creation, rename and deletion under it", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const projects = yield* Projects;
          const project = yield* projects.create(admin, org, { name: "main" });
          yield* projects.update(admin, project.id, { name: "primary", revision: 1 });
          // Saving the same name changes nothing worth a line.
          yield* projects.update(admin, project.id, { name: "primary", revision: 2 });
          yield* projects.delete(admin, project.id);
          const filed = yield* select`
            SELECT verb, organisation_id, project_id, unit_id, place, detail_json
            FROM history_entry WHERE verb LIKE 'project.%' ORDER BY at, id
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
      ),
    );
  });

  describe("catalog/Units", () => {
    it.effect("gives every unit finite default limits and its own bridge address", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
      ),
    );

    it.effect("orders starts within the project or across a share", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
      ),
    );

    it.effect("renames a unit and nothing else through PATCH", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
      ),
    );

    it.effect("needs Configuration full on the project to delete, and leaves a tombstone", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
          assert.strictEqual(decided.decisions[0]?.status, "deny");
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
          yield* writeRows(
            SqlClient.SqlClient.use(
              (sql) => sql`
              INSERT INTO managed_file (id, unit_id, target, kind, content, created_at, updated_at)
              VALUES (${file}, ${lobby.id}, '/etc/motd', 'text', 'hi', 0, 0)
            `,
            ),
          );
          yield* writeRows(
            SqlClient.SqlClient.use(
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
      ),
    );

    it.effect("publishes host ports only from the organisation's free ranges", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
      ),
    );

    it.effect("stages a port a process on the host holds, but never one another server has", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
          yield* writeRows(
            SqlClient.SqlClient.use(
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
      ),
    );

    it.effect(
      "replaces an organisation's port ranges at once, never stranding a published port",
      () =>
        world(({ admin, org }) =>
          Effect.gen(function* () {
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
            yield* Effect.forEach(
              ports.value,
              (port) => units.removePort(admin, lobby.id, port.id),
              { concurrency: 1, discard: true },
            );
            const cleared = yield* setRanges([]);
            assert.deepStrictEqual(cleared.portRanges, []);
            const released = yield* select`
            SELECT count(*) FROM port_range
            WHERE organisation_id = ${org} AND released_at IS NOT NULL
          `;
            assert.isAbove(Number(released[0]?.[0]), 0, "unused ranges are released, not erased");
          }),
        ),
    );

    it.effect("edits a published port in place, its domains still linked", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
          yield* writeRows(
            SqlClient.SqlClient.use(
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
            Arr.map(refusedPorts, (error) =>
              error._tag === "Conflict" ? error.detail : error._tag,
            ),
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
      ),
    );

    it.effect("holds a running server's published ports until it stops", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
            writeRows(
              SqlClient.SqlClient.use(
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
      ),
    );

    it.effect("refuses a port range edit made against a stale organisation", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const organisations = yield* Organisations;
          const revisionOf = Effect.map(
            organisations.get(admin, org),
            ({ value }) => value.revision,
          );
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
      ),
    );

    it.effect("never publishes the node's own port through a range that took it earlier", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const projects = yield* Projects;
          const units = yield* Units;
          const project = yield* projects.create(admin, org, { name: "main" });
          const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
          // Added while alloco listened elsewhere: `ALLOCO_PORT` moved into it since.
          const range = yield* Ids.make("rng");
          yield* writeRows(
            SqlClient.SqlClient.use(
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
      ),
    );
  });

  describe("catalog/Recipes", () => {
    // What making a server reads (`Parser.parse`) is what every write of a recipe checks.
    it.effect("refuses YAML no server could be made from, on create and on update alike", () =>
      world(({ admin }) =>
        Effect.gen(function* () {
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
            yield* refused(
              recipes.create(admin, { slug: "other", name: "Other", yaml }),
              "Invalid",
            );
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
      ),
    );

    it.effect("appends immutable revisions and refuses a delete while units use it", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
      ),
    );
  });

  describe("catalog/Variables", () => {
    it.effect("seals secrets into scv_ versions and never reads them back", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
      ),
    );
  });

  describe("catalog/Variables reveal", () => {
    it.effect("reveals a secret to a person with Configuration write, and records it", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
      ),
    );

    it.effect("refuses Viewers, Operators and every agent token, approved or not", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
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
          const agent = yield* TestAccess.agent(admin, [{ scope, roleId: Access.OWNER_ROLE_ID }]);
          const reveal = (principal: Parameters<typeof variables.reveal>[0]) =>
            refusal(variables.reveal(principal, own, "POSTGRES_PASSWORD"));

          const byViewer = yield* reveal(viewer.principal);
          const byOperator = yield* reveal(operator.principal);
          const byAppOwner = yield* reveal(appOwner.principal);
          const byAgent = yield* reveal(agent);
          assert.strictEqual(byViewer, "Forbidden");
          assert.strictEqual(byOperator, "Forbidden");
          assert.strictEqual(
            byAppOwner,
            "NotFound",
            "Owner of another server does not see this one",
          );
          assert.strictEqual(byAgent, "Forbidden");
          const asked = yield* select`SELECT id FROM approval_request`;
          assert.deepStrictEqual(asked, [], "a token is refused, never asks");
          const recorded = yield* select`
            SELECT id FROM history_entry WHERE verb = 'secret.revealed'
          `;
          assert.deepStrictEqual(recorded, [], "a refused reveal records nothing");
        }),
      ),
    );
  });

  describe("catalog/Variables approvals", () => {
    it.effect("runs an allowed secret edit once, and refuses a changed secret", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const projects = yield* Projects;
          const variables = yield* Variables;
          const tokens = yield* Tokens;
          const project = yield* projects.create(admin, org, { name: "main" });
          const owner = { kind: "project", id: project.id } as const;
          const agent = yield* TestAccess.agent(admin, [
            { scope: Access.projectScope(project.id), roleId: Access.VIEWER_ROLE_ID },
          ]);
          const set = (secret: string) =>
            [{ op: "set", key: "TOKEN", kind: "secret", value: secret }] as const;

          const asked = yield* Effect.flip(variables.edit(agent, owner, set("first-secret")));
          assert.strictEqual(asked._tag, "ApprovalRequired");
          if (asked._tag !== "ApprovalRequired") return;
          const approval = { approval: asked.requestId };
          const stored = yield* select`SELECT payload_digest FROM approval_request`;
          const beforeApproval = yield* refusal(
            variables.edit(agent, owner, set("other"), approval),
          );
          yield* tokens.decide(admin, asked.requestId, "allow_once");
          const afterApproval = yield* refusal(
            variables.edit(agent, owner, set("other"), approval),
          );
          yield* variables.edit(agent, owner, set("first-secret"), approval);
          const spent = yield* refusal(variables.edit(agent, owner, set("first-secret"), approval));

          assert.strictEqual(beforeApproval, "Forbidden");
          assert.strictEqual(afterApproval, "Forbidden");
          assert.strictEqual(spent, "Forbidden");
          assert.notInclude(String(stored), "first-secret");
          assert.match(String(stored[0]?.[0]), /^[0-9a-f]{64}$/u, "a keyed digest");
        }),
      ),
    );
  });

  describe("catalog/NodeHealth", () => {
    it.effect("keeps the latest check results for the node admin alone", () =>
      world(({ admin, org }) =>
        Effect.gen(function* () {
          const health = yield* NodeHealth;
          // The live database's own check is always there, read as it stands.
          const empty = yield* health.read(admin);
          const live = empty.value.checks[0];
          if (live === undefined) return assert.fail("no live database check");
          assert.deepStrictEqual(
            empty.value.checks.map((check) => [check.id, check.status]),
            [["store-integrity", "pass"]],
          );
          const report: Catalog.NodeHealthReport = {
            checks: [
              {
                id: "project-quotas",
                status: "degraded",
                title: "Project quotas",
                found: "ext4 without prjquota",
                effect: "Disk limits fall back to soft limits.",
                fix: "Mount /srv/alloco/volumes with prjquota.",
                ranAt: DateTime.makeUnsafe(0),
              },
            ],
          };
          yield* health.write(admin, report);
          const stored = yield* health.read(admin);
          assert.deepStrictEqual(stored.value, { checks: [...report.checks, live] });
          const bob = yield* join(admin, "bob", Access.orgScope(org), Access.OWNER_ROLE_ID);
          yield* refused(health.read(bob.principal), "Forbidden");
        }),
      ),
    );
  });
});
