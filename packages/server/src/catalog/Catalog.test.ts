import { Access, Catalog, Ids } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import { KnownSecrets } from "@alloco/runtime/engine/KnownSecrets.ts";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { Organisations } from "#access/Organisations.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Shares from "#access/Shares.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { answers, conflict, join, refuses, select } from "#access/TestAccess.ts";
import { Recipes } from "#recipes/Recipes.ts";
import { recipeYaml } from "#recipes/TestRecipes.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";
import { SecretNotFound } from "#store/StoreErrors.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as AddressPool from "./AddressPool.ts";
import { Projects } from "./Projects.ts";
import { catalogTest, retire, TestNode } from "./TestCatalog.ts";
import { fetchUnit } from "./UnitRows.ts";
import { Units, updateRecord } from "./Units.ts";
import * as UnitSecrets from "./UnitSecrets.ts";
import { type Owner, Variables } from "./Variables.ts";

const write = (strings: TemplateStringsArray, ...args: ReadonlyArray<unknown>) =>
  TestStore.write(WriteSql.use((sql) => sql(strings, ...args)));

/** Why `call` is refused, in the words its caller reads. */
const saysOf = <A, E extends { readonly message: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(call), ({ message }) => message);

/** Project `main` with the stopped servers `lobby` and `hub`, and ports 30000-30100 to publish. */
const stocked = Effect.fnUntraced(function* ({
  admin,
  org,
}: Pick<TestAccess.World, "admin" | "org">) {
  const projects = yield* Projects;
  const units = yield* Units;
  const organisations = yield* Organisations;
  const project = yield* projects.create(admin, org, { name: "main" });
  const make = (name: string, more: Partial<Parameters<typeof units.create>[2]> = {}) =>
    units.create(admin, project.id, { name, kind: "game", ...more });
  const lobby = yield* make("lobby");
  const hub = yield* make("hub");
  const range = yield* organisations.addPortRange(admin, org, {
    fromPort: 30_000,
    toPort: 30_100,
  });
  const observe = (state: string) =>
    write`UPDATE unit SET observed_state = ${state} WHERE id = ${lobby.id}`;
  return { projects, units, organisations, project, make, lobby, hub, range, observe };
});

const secret = (key: string, value: string) => ({ op: "set", key, kind: "secret", value }) as const;
const plain = (key: string, value: string) => ({ op: "set", key, kind: "value", value }) as const;

const isUnitLimits = Schema.is(Catalog.UnitLimits);

const RECIPE = recipeYaml("ghcr.io/example/game:1");

layer(TestStore.platform, { buildPerTest: true })("catalog", (it) => {
  it.effect(
    "gives each project the first free /24 of the pool, and keeps it when the pool changes",
    catalogTest(function* ({ admin, org }) {
      const projects = yield* Projects;
      const one = yield* projects.create(admin, org, { name: "one" });
      const two = yield* projects.create(admin, org, { name: "two" });
      assert.deepStrictEqual([one.subnet, two.subnet], ["10.42.1.0/24", "10.42.2.0/24"]);
      yield* projects.delete(admin, one.id);
      const three = yield* projects.create(admin, org, { name: "three" });
      assert.strictEqual(three.subnet, "10.42.1.0/24");

      // The node restarts with ALLOCO_ADDRESS_POOL=10.43.0.0/16.
      const moved = yield* Effect.provideService(Projects, AddressPool.AddressPool, {
        a: 10,
        b: 43,
      });
      const after = yield* moved.create(admin, org, { name: "after" });
      assert.strictEqual(after.subnet, "10.43.1.0/24");
      const { value: kept } = yield* moved.get(admin, two.id);
      assert.strictEqual(kept.subnet, "10.42.2.0/24");
      const server = yield* (yield* Units).create(admin, after.id, { name: "a", kind: "game" });
      assert.strictEqual(server.bridgeIp, "10.43.1.2");
    }),
  );

  it.effect(
    "edits a project at its revision, deletes it once empty, and files both in the history",
    catalogTest(function* ({ admin, org }) {
      const projects = yield* Projects;
      const { id } = yield* projects.create(admin, org, { name: "main" });
      yield* answers(conflict(projects.create(admin, org, { name: "main" })), "name_taken");
      const look = { icon: "hard drive", color: "violet" };
      yield* projects.update(admin, id, { name: "main", look, revision: 1 });
      yield* projects.update(admin, id, { name: "primary", revision: 2 });
      const { value: listed } = yield* projects.list(admin, org);
      assert.deepStrictEqual(listed[0]?.look, look, "a rename keeps the look");
      const cleared = yield* projects.update(admin, id, {
        name: "primary",
        look: null,
        revision: 3,
      });
      assert.isNull(cleared.look);
      const stale = projects.update(admin, id, { name: "again", revision: 3 });
      yield* answers(conflict(stale), "stale_revision");

      const lobby = yield* (yield* Units).create(admin, id, { name: "lobby", kind: "game" });
      yield* answers(conflict(projects.delete(admin, id)), "project_not_empty");
      yield* retire(lobby.id);
      yield* projects.delete(admin, id);
      yield* answers(
        select`
          SELECT verb, organisation_id, project_id, unit_id, place, detail_json,
            actor = 'system'
          FROM history_entry WHERE verb LIKE 'project.%' ORDER BY at, seq
        `,
        [
          ["project.created", org, id, null, `project:${id}`, '{"name":"main"}', 0],
          ["project.renamed", org, id, null, `project:${id}`, '{"from":"main","to":"primary"}', 0],
          ["project.deleted", org, id, null, `project:${id}`, '{"name":"primary"}', 0],
        ],
      );
    }),
  );

  it.effect(
    "gives every server finite limits, a bridge address and a name of its own",
    catalogTest(function* (world) {
      const { hub, lobby, make, units } = yield* stocked(world);
      assert.deepInclude(lobby, {
        limits: Catalog.DEFAULT_LIMITS,
        bridgeIp: "10.42.1.2",
        wantedState: "stopped",
      });
      assert.strictEqual(hub.bridgeIp, "10.42.1.3");
      const smallest = { cpuMillis: 10, memoryMiB: 6, pidsLimit: 1 };
      const tiny = yield* make("tiny", { limits: smallest });
      assert.deepStrictEqual(tiny.limits, smallest);
      for (const over of [
        { cpuMillis: 0 },
        { cpuMillis: 9 },
        { memoryMiB: 5 },
        { pidsLimit: 4097 },
      ]) {
        const limits = { ...smallest, ...over };
        yield* refuses("Invalid", make("bad", { limits }));
        assert.isFalse(isUnitLimits(limits));
      }

      const rename = (name: string, revision: number) =>
        TestStore.write(
          Effect.gen(function* () {
            const found = yield* fetchUnit(lobby.id);
            yield* updateRecord(() => Effect.succeed(false), found, { name, revision }, false);
          }),
        );
      yield* rename("arena", 1);
      const { value: renamed } = yield* units.get(world.admin, lobby.id);
      assert.deepStrictEqual(
        [renamed.name, renamed.revision, renamed.limits, renamed.wantedState],
        ["arena", 2, lobby.limits, lobby.wantedState],
      );
      yield* answers(conflict(rename("hub", 2)), "name_taken");
      yield* answers(conflict(rename("x", 1)), "stale_revision");
    }),
  );

  it.effect(
    "starts a server only after others its creator sees, and never says which exist",
    catalogTest(function* (world) {
      const { admin, org } = world;
      const { lobby, make, organisations, project, projects, units } = yield* stocked(world);
      const friends = yield* organisations.create(admin, {
        name: "friends",
        budget: TestAccess.BUDGET,
      });
      const theirs = yield* projects.create(admin, friends.id, { name: "shared" });
      const auth = yield* units.create(admin, theirs.id, { name: "auth", kind: "app" });
      const startsAfter = [lobby.id, auth.id];
      yield* refuses("Invalid", make("gateway", { startsAfter }));
      yield* Shares.create(admin, {
        scope: Access.unitScope(auth.id),
        receivingOrgId: org,
      });
      const gateway = yield* make("gateway", { startsAfter });
      assert.sameMembers([...gateway.startsAfter], startsAfter);

      // Another project of the same organisation: the admin sees it, the lead of `main` does not.
      const tools = yield* projects.create(admin, org, { name: "tools" });
      const cache = yield* units.create(admin, tools.id, { name: "cache", kind: "app" });
      const worker = yield* make("worker", { startsAfter: [cache.id] });
      assert.deepStrictEqual(worker.startsAfter, [cache.id]);
      const onMain = Access.projectScope(project.id);
      const lead = yield* join(admin, "lead", onMain, Access.OWNER_ROLE_ID);
      const nowhere = Ids.UnitId.make(`unt_${TestAccess.NOWHERE}`);
      const batch = (after: Ids.UnitId) =>
        units.create(lead.principal, project.id, {
          name: "batch",
          kind: "app",
          startsAfter: [after],
        });
      yield* refuses("Invalid", batch(cache.id), batch(nowhere));
      const unseen = yield* saysOf(batch(cache.id));
      yield* answers(saysOf(batch(nowhere)), unseen.replace(cache.id, nowhere));
    }),
  );

  it.effect(
    "leaves nothing of a deleted server but its name",
    catalogTest(function* (world) {
      const { admin, org } = world;
      const { lobby, organisations, project, range, units } = yield* stocked(world);
      yield* units.addPort(admin, lobby.id, {
        containerPort: 25565,
        protocol: "tcp",
        hostPort: 30_005,
      });
      yield* TestAccess.volume(project.id, "world", [lobby.id]);
      const file = yield* Ids.make("mfl");
      yield* write`
        INSERT INTO managed_file (id, unit_id, target, kind, content, created_at, updated_at)
        VALUES (${file}, ${lobby.id}, '/etc/motd', 'text', 'hi', 0, 0)
      `;
      yield* write`
        INSERT INTO key_patch (unit_id, target, format, entries_json, created_at, updated_at)
        VALUES (${lobby.id}, '/server.properties', 'properties', '{}', 0, 0)
      `;
      const friends = yield* organisations.create(admin, {
        name: "friends",
        budget: TestAccess.BUDGET,
      });
      const share = yield* Shares.create(admin, {
        scope: Access.unitScope(lobby.id),
        receivingOrgId: friends.id,
      });
      yield* refuses("Conflict", organisations.releasePortRange(admin, org, range.id));

      yield* retire(lobby.id);
      yield* refuses("NotFound", units.get(admin, lobby.id));
      yield* answers(
        select`
          SELECT name, deleted_at IS NOT NULL,
            (SELECT count(*) FROM unit_port WHERE unit_id = u.id),
            (SELECT count(*) FROM mount WHERE unit_id = u.id),
            (SELECT count(*) FROM managed_file WHERE unit_id = u.id),
            (SELECT count(*) FROM key_patch WHERE unit_id = u.id),
            (SELECT count(*) FROM share WHERE id = ${share.id} AND revoked_at IS NULL)
          FROM unit u WHERE id = ${lobby.id}
        `,
        [["lobby", 1, 0, 0, 0, 0, 0]],
      );
      yield* organisations.releasePortRange(admin, org, range.id);
    }),
  );

  it.effect(
    "publishes a port only where its organisation may and no other server does",
    catalogTest(function* (world) {
      const { admin, org } = world;
      const { hub, lobby, units } = yield* stocked(world);
      // Made while alloco listened elsewhere: `ALLOCO_PORT` moved into it since.
      const range = yield* Ids.make("rng");
      yield* write`
        INSERT INTO port_range (id, organisation_id, from_port, to_port, created_at)
        VALUES (${range}, ${org}, 4000, 4200, 0)
      `;
      const game = { containerPort: 6567, protocol: "tcp", hostPort: 30_000 } as const;
      const first = yield* units.addPort(admin, lobby.id, game);
      yield* refuses(
        "Conflict",
        units.addPort(admin, lobby.id, { containerPort: 6567, protocol: "tcp" }),
        units.addPort(admin, hub.id, game),
      );
      yield* units.removePort(admin, lobby.id, first.id);
      const taken = yield* units.addPort(admin, hub.id, game);
      yield* answers(
        Effect.map(units.ports(admin, hub.id), ({ value }) => value),
        [taken],
      );

      const web = yield* units.addPort(admin, lobby.id, {
        containerPort: 8080,
        protocol: "tcp",
        http: true,
      });
      const publish = (hostPort: number | null) =>
        units.updatePort(admin, lobby.id, web.id, { hostPort });
      const refusals = {
        32_000:
          "Port 32000/tcp is outside the organisation's port ranges. Choose a port in an allowed range.",
        30_000: "Port 30000/tcp is published by another server. Choose another port.",
        443: "Port 443/tcp is reserved for the node. Choose another port.",
        [TestAccess.ALLOCO_PORT]: "Port 4180/tcp is reserved for the node. Choose another port.",
      };
      for (const [hostPort, why] of Object.entries(refusals)) {
        yield* answers(saysOf(publish(Number(hostPort))), why);
      }
      const domain = yield* Ids.make("dom");
      yield* write`
        INSERT INTO domain_claim (id, port_id, kind, hostname, verification_token,
          acme_state, created_at, updated_at)
        VALUES (${domain}, ${web.id}, 'http', 'map.example.org', ${"0".repeat(32)},
          'waiting_for_dns', 0, 0)
      `;
      for (const hostPort of [30_001, 4181, null]) {
        const edited = yield* publish(hostPort);
        assert.deepInclude(edited, { id: web.id, hostPort });
      }
      yield* answers(select`SELECT port_id FROM domain_claim`, [[web.id]], "its domain stays");
      const beside = yield* units.addPort(admin, lobby.id, { ...game, protocol: "udp" });
      assert.strictEqual(beside.hostPort, 30_000, "TCP and UDP may share a host port");
      yield* refuses("NotFound", units.updatePort(admin, hub.id, web.id, { hostPort: 30_002 }));
    }),
  );

  it.effect(
    "keeps a live server's public ports, and gives it none that the host already uses",
    catalogTest(function* (world) {
      const { admin } = world;
      const { lobby, observe, units } = yield* stocked(world);
      const { ports } = yield* TestNode;
      const add = (containerPort: number, hostPort: number | null) =>
        units.addPort(admin, lobby.id, {
          containerPort,
          protocol: "udp",
          ...(hostPort === null ? {} : { hostPort }),
        });
      const move = (port: Ids.PortId, hostPort: number | null) =>
        units.updatePort(admin, lobby.id, port, { hostPort });
      ports.udp.add(30_000).add(30_001);
      // A cutover: the old server still runs on the host while the stopped one is staged.
      const game = yield* add(80, 30_000);
      yield* move(game.id, 30_001);
      const query = yield* add(81, null);

      const live = "Stop the server before changing or unpublishing a live public port.";
      for (const state of ["starting", "running", "stopping"]) {
        yield* observe(state);
        yield* answers(saysOf(move(game.id, 30_002)), live, state);
        yield* answers(saysOf(move(game.id, null)), live, state);
        yield* answers(saysOf(units.removePort(admin, lobby.id, game.id)), live, state);
      }
      // Its next restart, or crash restart, must find a new port free.
      const outside = "Port 30000/udp is in use by a process outside alloco. Choose another port.";
      yield* answers(saysOf(add(82, 30_000)), outside);
      yield* answers(saysOf(move(query.id, 30_000)), outside);
      yield* move(query.id, 30_003);
      yield* move(game.id, 30_001);
      const { value: kept } = yield* units.ports(admin, lobby.id);
      assert.deepStrictEqual(
        kept.map(({ hostPort }) => hostPort),
        [30_001, 30_003],
      );
      yield* observe("halted");
      yield* move(game.id, null);
      yield* observe("running");
      yield* units.removePort(admin, lobby.id, game.id);
    }),
  );

  it.effect(
    "replaces an organisation's port ranges at once, and never strands a published port",
    catalogTest(function* (world) {
      const { admin, org } = world;
      const { lobby, organisations, units } = yield* stocked(world);
      type Spans = ReadonlyArray<readonly [number, number]>;
      const revision = Effect.map(organisations.get(admin, org), ({ value }) => value.revision);
      const setAt = (spans: Spans, at: number) =>
        organisations.setPortRanges(admin, org, {
          ranges: spans.map(([fromPort, toPort]) => ({ fromPort, toPort })),
          revision: at,
        });
      const set = (spans: Spans) => Effect.flatMap(revision, (at) => setAt(spans, at));
      const friends = yield* organisations.create(admin, {
        name: "friends",
        budget: TestAccess.BUDGET,
      });
      yield* organisations.addPortRange(admin, friends.id, { fromPort: 40_000, toPort: 40_010 });
      const publish = (containerPort: number, hostPort: number) =>
        units.addPort(admin, lobby.id, { containerPort, protocol: "udp", hostPort });
      const low = yield* publish(1, 30_010);
      const high = yield* publish(2, 30_090);

      const accepted: ReadonlyArray<Spans> = [
        [[30_000, 30_099]],
        [
          [30_000, 30_049],
          [30_050, 30_099],
        ],
        [
          [30_000, 30_049],
          [30_050, 30_099],
          [30_200, 30_210],
        ],
        [
          [30_000, 30_020],
          [30_080, 30_099],
        ],
      ];
      for (const spans of accepted) {
        const { portRanges } = yield* set(spans);
        assert.deepStrictEqual(
          portRanges.map(({ fromPort, toPort }) => [fromPort, toPort]),
          spans.map((span) => [...span]),
        );
      }
      const { value: before } = yield* organisations.get(admin, org);
      const refusals: ReadonlyArray<readonly [Spans, string]> = [
        [[[30_000, 30_020]], "Servers still publish these ports outside the new ranges: 30090."],
        [
          [
            [30_000, 30_050],
            [30_040, 30_099],
          ],
          "Ports 30000-30050: overlaps another of the organisation's ranges.",
        ],
        [
          [
            [30_000, 30_099],
            [40_005, 40_020],
          ],
          "Ports 40005-40020: assigned to another organisation. Choose a different range.",
        ],
        [
          [
            [30_000, 30_099],
            [443, 443],
          ],
          "Port 443: the node itself uses 443.",
        ],
        [[[30_099, 30_000]], "The range ends before it starts."],
      ];
      for (const [spans, why] of refusals) yield* answers(saysOf(set(spans)), why);
      yield* answers(conflict(setAt([[30_000, 30_099]], before.revision - 1)), "stale_revision");
      const { value: after } = yield* organisations.get(admin, org);
      assert.deepStrictEqual(after, before, "a refusal changes nothing");
      const same = yield* set([
        [30_000, 30_020],
        [30_080, 30_099],
      ]);
      assert.deepStrictEqual(same, before, "nor does the same set again");

      yield* units.removePort(admin, lobby.id, low.id);
      yield* units.removePort(admin, lobby.id, high.id);
      const cleared = yield* set([]);
      assert.deepStrictEqual(cleared.portRanges, []);
      const added = yield* organisations.addPortRange(admin, org, {
        fromPort: 32_000,
        toPort: 32_010,
      });
      const afterAdd = yield* revision;
      yield* organisations.releasePortRange(admin, org, added.id);
      const afterRelease = yield* revision;
      assert.isTrue(cleared.revision < afterAdd && afterAdd < afterRelease);
    }),
  );

  it.effect(
    "refuses a recipe no server could be made from, on create and on update alike",
    catalogTest(function* ({ admin }) {
      const recipes = yield* Recipes;
      const { id } = yield* recipes.create(admin, { slug: "game", name: "Game", yaml: RECIPE });
      const variable = (yaml: string) =>
        RECIPE.replace("volumes:", `variables:\n  ${yaml}\nvolumes:`);
      for (const yaml of [
        "slug: game\nname: Game\nruntime: { image: 7, user: { uid: -1 } }\n",
        "not: [a, recipe\n",
        variable("RCON: { secret: true, default: hunter2 }"),
        variable('MOTD: { default: "${{ unescaped }}" }'),
      ]) {
        yield* refuses(
          "Invalid",
          recipes.create(admin, { slug: "other", name: "Other", yaml }),
          recipes.update(admin, id, { yaml, revision: 1 }),
        );
      }
      const { value: listed } = yield* recipes.list(admin);
      assert.deepStrictEqual(
        listed.map((each) => [each.slug, each.latestRevision.number, each.revision]),
        [["game", 1, 1]],
      );
    }),
  );

  it.effect(
    "keeps every revision of a recipe, until it is deleted once no server uses it",
    catalogTest(function* (world) {
      const { admin } = world;
      const { make, project } = yield* stocked(world);
      const recipes = yield* Recipes;
      const recipe = yield* recipes.create(admin, { slug: "game", name: "Game", yaml: RECIPE });
      const save = (yaml: string, revision: number) =>
        recipes.update(admin, recipe.id, { yaml, revision });
      const same = yield* save(RECIPE, recipe.revision);
      assert.strictEqual(same.latestRevision.id, recipe.latestRevision.id);
      const next = yield* save(`${RECIPE}# 2\n`, same.revision);
      assert.notStrictEqual(next.latestRevision.hash, recipe.latestRevision.hash);
      const last = yield* save(`${RECIPE}# 3\n`, next.revision);

      const { value: page } = yield* recipes.revisions(admin, recipe.id, { limit: 2 });
      assert.deepStrictEqual(
        page.revisions.map(({ id, number }) => [id, number]),
        [
          [last.latestRevision.id, 3],
          [next.latestRevision.id, 2],
        ],
      );
      assert.notProperty(page.revisions[0], "yaml", "a page leaves the YAML out");
      const before = next.latestRevision.id;
      assert.strictEqual(page.nextBefore, before);
      const { value: rest } = yield* recipes.revisions(admin, recipe.id, { before, limit: 2 });
      assert.deepStrictEqual(
        [rest.revisions.map(({ id }) => id), rest.nextBefore],
        [[recipe.latestRevision.id], null],
      );
      const read = yield* recipes.revision(admin, recipe.id, before);
      assert.deepInclude(read.value, { number: 2, yaml: `${RECIPE}# 2\n` });

      const other = yield* recipes.create(admin, { slug: "other", name: "Other", yaml: RECIPE });
      yield* refuses("NotFound", recipes.revision(admin, other.id, before));
      const { value: foreign } = yield* recipes.revisions(admin, other.id, { before, limit: 2 });
      assert.deepStrictEqual(foreign.revisions, [], "a foreign cursor reads nothing");

      const onMain = Access.projectScope(project.id);
      const { principal: bob } = yield* join(admin, "bob", onMain, Access.OWNER_ROLE_ID);
      yield* refuses("Forbidden", recipes.create(bob, { slug: "x", name: "X", yaml: RECIPE }));
      const { value: readable } = yield* recipes.list(bob);
      assert.lengthOf(readable, 2);

      const user = yield* make("user", { recipeId: recipe.id });
      yield* answers(saysOf(recipes.delete(admin, recipe.id)), "1 unit still uses this recipe.");
      yield* retire(user.id);
      yield* recipes.delete(admin, recipe.id);
      yield* refuses(
        "NotFound",
        recipes.get(admin, recipe.id),
        recipes.revisions(admin, recipe.id, { limit: 50 }),
        recipes.revision(admin, recipe.id, before),
      );
    }),
  );

  it.effect(
    "tells readers of a server that its project's variables changed, without their values",
    catalogTest(function* (world) {
      const { admin } = world;
      const { lobby, project, projects } = yield* stocked(world);
      const live = yield* (yield* EventBus).subscribe({});
      yield* projects.update(admin, project.id, { name: "primary", revision: 1 });
      yield* (yield* Variables).edit(admin, { kind: "project", id: project.id }, [
        secret("ALLOCO_PROJECT", "private"),
      ]);
      const signals = yield* Queue.takeAll(live);
      assert.deepStrictEqual(
        signals.flatMap((signal) =>
          signal._tag === "event" && signal.event.scope === Access.unitScope(lobby.id)
            ? [signal.event.data]
            : [],
        ),
        [{ kind: "variables" }, { kind: "variables" }],
      );
    }),
  );

  it.effect(
    "seals a secret, shows it to nobody, and reveals it on the record to who may manage it",
    catalogTest(function* (world) {
      const { admin, org } = world;
      const { hub, lobby, project } = yield* stocked(world);
      const variables = yield* Variables;
      const shared: Owner = { kind: "project", id: project.id };
      const own: Owner = { kind: "unit", id: lobby.id };
      const written = yield* variables.edit(admin, shared, [
        plain("MODE", "survival"),
        secret("TOKEN", "of-the-project"),
      ]);
      assert.deepStrictEqual(
        written.map(({ key, kind, value }) => [key, kind, value]),
        [
          ["MODE", "value", "survival"],
          ["TOKEN", "secret", null],
        ],
      );
      yield* variables.edit(admin, own, [secret("PASSWORD", "of-the-server")]);
      const [sealed] = yield* select`
        SELECT v.value, s.scope, s.envelope FROM variable v
        JOIN secret_version s ON s.id = v.secret_version_id WHERE v.key = 'TOKEN'
      `;
      const [value, scope, envelope] = sealed ?? [];
      assert.deepStrictEqual([value, scope], [null, `org:${org}`]);
      assert.instanceOf(envelope, Uint8Array);
      assert.notInclude(new TextDecoder().decode(envelope), "of-the-project");

      const revealed = (owner: Owner, key: string, principal: Principal = admin) =>
        Effect.map(variables.reveal(principal, owner, key), (shown) => shown.value);
      const onMain = Access.projectScope(project.id);
      const { principal: operator } = yield* join(admin, "op", onMain, Access.OPERATOR_ROLE_ID);
      const onHub = Access.unitScope(hub.id);
      const { principal: neighbour } = yield* join(admin, "nb", onHub, Access.OWNER_ROLE_ID);
      const token = (roleId: Ids.RoleId) => TestAccess.agent(admin, [{ scope: onMain, roleId }]);
      const operating = yield* token(Access.OPERATOR_ROLE_ID);
      yield* refuses(
        "Forbidden",
        revealed(own, "PASSWORD", operator),
        revealed(own, "PASSWORD", operating),
      );
      yield* refuses(
        "NotFound",
        revealed(own, "PASSWORD", neighbour),
        revealed(shared, "MODE"),
        revealed(shared, "MISSING"),
        revealed(own, "TOKEN"),
      );
      const owning = yield* token(Access.OWNER_ROLE_ID);
      yield* answers(revealed(shared, "TOKEN"), "of-the-project");
      yield* answers(revealed(own, "PASSWORD", owning), "of-the-server");
      yield* answers(
        select`
          SELECT organisation_id, project_id, unit_id, detail_json FROM history_entry
          WHERE verb = 'secret.revealed' ORDER BY at, seq
        `,
        [
          [org, project.id, null, '{"key":"TOKEN"}'],
          [org, project.id, lobby.id, '{"key":"PASSWORD"}'],
        ],
        "a refused reveal records nothing",
      );

      const kept = yield* variables.edit(admin, shared, [
        { op: "keep", key: "TOKEN" },
        { op: "remove", key: "MODE" },
      ]);
      assert.deepStrictEqual(
        kept.map((variable) => [variable.key, variable.value]),
        [["TOKEN", null]],
      );
      yield* answers(
        Effect.map(variables.list(admin, shared), (listed) => listed.value),
        kept,
      );
      yield* refuses(
        "Invalid",
        variables.edit(admin, shared, [{ op: "keep", key: "MODE" }]),
        variables.edit(admin, shared, [
          { op: "remove", key: "TOKEN" },
          { op: "keep", key: "TOKEN" },
        ]),
      );
    }),
  );

  it.effect(
    "follows the secrets of a server and its project, and says which cannot be masked",
    catalogTest(function* (world) {
      const { admin } = world;
      const { lobby, project } = yield* stocked(world);
      const variables = yield* Variables;
      const shared: Owner = { kind: "project", id: project.id };
      const own: Owner = { kind: "unit", id: lobby.id };
      yield* variables.edit(admin, shared, [secret("TOKEN", "of-the-project")]);
      const edited = yield* variables.edit(admin, own, [
        secret("TOKEN", "of-the-server"),
        secret("PIN", "1234"),
        plain("MODE", "survival"),
        secret("BUNDLE", Array.from({ length: 12_000 }, (_, at) => at).join("+/")),
      ]);
      assert.deepStrictEqual(
        edited.map(({ key, unmasked }) => [key, unmasked]),
        [
          ["BUNDLE", "long"],
          ["MODE", undefined],
          ["PIN", "short"],
          ["TOKEN", undefined],
        ],
      );
      const { value: listed } = yield* variables.listUnit(admin, lobby.id);
      assert.deepStrictEqual(listed.variables, edited);
      yield* variables.edit(admin, own, [{ op: "remove", key: "BUNDLE" }]);

      const context = yield* Layer.build(UnitSecrets.layer);
      const current = yield* Context.get(context, KnownSecrets).of(lobby.id);
      const values = () => current().map(Redacted.value).toSorted();
      assert.deepStrictEqual(values(), ["1234", "of-the-project", "of-the-server"]);
      const settled = (expected: string) =>
        Effect.repeat(Effect.yieldNow, { until: () => values().includes(expected) });
      yield* variables.edit(admin, own, [secret("TOKEN", "replaced")]);
      yield* settled("replaced");
      yield* variables.edit(admin, shared, [secret("TOKEN", "replaced-too")]);
      yield* settled("replaced-too");
      assert.deepStrictEqual(values(), ["1234", "replaced", "replaced-too"]);
    }),
  );

  it.effect(
    "reads secrets again only when they changed or could not be read, and forgets deleted servers",
    catalogTest(function* (world) {
      const { admin } = world;
      const { lobby, units } = yield* stocked(world);
      const readDb = yield* ReadDb;
      const secrets = yield* Secrets;
      let reads = 0;
      let isBroken = false;
      const context = yield* Layer.build(UnitSecrets.layer).pipe(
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
      const known = Effect.map(Context.get(context, KnownSecrets).of(lobby.id), (now) =>
        now().map(Redacted.value),
      );
      const settled = Effect.repeat(Effect.yieldNow, { times: 200 });

      yield* answers(known, []);
      yield* units.addPort(admin, lobby.id, { containerPort: 80, protocol: "tcp" });
      yield* settled;
      yield* answers(known, []);
      assert.strictEqual(reads, 1, "a server without secrets is known too");

      isBroken = true;
      yield* (yield* Variables).edit(admin, { kind: "unit", id: lobby.id }, [
        secret("TOKEN", "s3cr3t-value"),
      ]);
      yield* settled;
      isBroken = false;
      yield* answers(known, ["s3cr3t-value"]);
      const before = reads;
      yield* answers(known, ["s3cr3t-value"]);
      assert.strictEqual(reads, before);
      yield* retire(lobby.id);
      yield* settled;
      yield* answers(known, []);
    }),
  );
});
