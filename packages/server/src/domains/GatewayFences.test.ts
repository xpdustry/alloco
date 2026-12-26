/**
 * Nothing alloco told the outside world about is handed out while the outside world may still
 * point at it: an address or hostname Caddy may still route, a `/24` the engine still has a bridge on.
 */
import { Ids } from "@alloco/contract";
import { assert, describe, it as plain, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { select } from "#access/TestAccess.ts";
import { Projects } from "#catalog/ProjectService.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { TestProjectNetworks } from "#catalog/TestProjectNetworks.ts";
import { Units } from "#catalog/UnitService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as GatewayConfig from "./CaddyConfig.ts";
import { CaddySync } from "./CaddySync.ts";
import { Domains } from "./DomainService.ts";
import * as FakeCaddy from "./FakeCaddy.ts";
import { lifted, names } from "./GatewayFences.ts";
import { stateOf } from "./GatewayStatus.ts";

const { httpUnit, otherOrg } = TestCatalog;
type Target = TestCatalog.Target;
type Scene = TestCatalog.Scene;
const { stack, emptyDns, claimAndPoint } = TestCatalog;
const onGateway = TestCatalog.gatewayTest({ panelHostnames: ["console.example.net"] });

const served = Effect.fn("GatewayFenceTest.served")(function* (
  scene: Scene,
  target: Target,
  hostname: string,
) {
  const { domain, state } = yield* claimAndPoint(scene, target, hostname);
  assert.strictEqual(state, "active");
  const status = yield* (yield* CaddySync).reconcileNow;
  assert.strictEqual(stateOf(status), "synced");
  return domain;
});

/** From now on Caddy refuses every config that no longer routes `hostname`. */
const refuseDropping = (hostname: string) =>
  Effect.flatMap(FakeCaddy.FakeCaddyControl, (control) =>
    control.rejectWhen((config) =>
      GatewayConfig.canonical(config).includes(`"${hostname}"`)
        ? undefined
        : "fixture refuses to drop the route",
    ),
  );

/** Caddy takes configs again, and the Caddy sync sends the one it refused. */
const accepting = Effect.gen(function* () {
  yield* (yield* FakeCaddy.FakeCaddyControl).rejectWhen(undefined);
  const status = yield* (yield* CaddySync).resync;
  assert.strictEqual(stateOf(status), "synced");
  return status;
});

/** `count` servers of `project` straight into SQLite, taking `.first` onwards of `network`. */
const fill = Effect.fn("GatewayFenceTest.fill")(function* (
  project: Ids.ProjectId,
  network: string,
  first: number,
) {
  const rows = yield* Effect.forEach(
    Arr.range(first, 254),
    (host) => Effect.map(Ids.make("unt"), (id) => ({ id, host })),
    { concurrency: 1 },
  );
  yield* TestStore.write(
    WriteSql.use((sql) =>
      Effect.forEach(
        rows,
        ({ id, host }) => sql`
            INSERT INTO unit
              (id, project_id, name, kind, bridge_ip, limits_json, wanted_state, created_at,
                updated_at)
            VALUES (${id}, ${project}, ${`filler-${host}`}, 'app', ${`${network}.${host}`}, '{}',
              'stopped', 0, 0)
          `,
        { concurrency: 1, discard: true },
      ),
    ),
  );
});

/** Live projects straight into SQLite, on every slot no project ever had. */
const fillSlots = Effect.fn("GatewayFenceTest.fillSlots")(function* (org: Ids.OrgId) {
  const used = yield* select`SELECT subnet FROM project`;
  const taken = new Set(Arr.map(used, (row) => String(row[0])));
  const slots = Arr.filter(Arr.range(1, 254), (n) => !taken.has(`10.42.${n}.0/24`));
  const rows = yield* Effect.forEach(
    slots,
    (slot) => Effect.map(Ids.make("prj"), (id) => ({ id, slot })),
    { concurrency: 1 },
  );
  yield* TestStore.write(
    WriteSql.use((sql) =>
      Effect.forEach(
        rows,
        ({ id, slot }) => sql`
            INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
            VALUES (${id}, ${org}, ${`filler-${slot}`}, ${`10.42.${slot}.0/24`}, 0, 0)
          `,
        { concurrency: 1, discard: true },
      ),
    ),
  );
});

const conflictDetail = <A, R>(call: Effect.Effect<A, { readonly _tag: string }, R>) =>
  Effect.map(Effect.flip(call), (error) => ({
    tag: error._tag,
    code: "code" in error ? error.code : undefined,
    detail: "detail" in error ? error.detail : undefined,
  }));

describe("domains/CaddySync fence reading", () => {
  plain("names an address or hostname only as a whole", () => {
    const config = '{"dial":"10.42.1.25:8080","host":["app.example.com","*.zone.example.org"]}';
    assert.isTrue(names(config, "10.42.1.25"));
    assert.isFalse(names(config, "10.42.1.2"));
    assert.isFalse(names(config, "0.42.1.25"));
    assert.isTrue(names(config, "app.example.com"));
    assert.isTrue(names(config, "APP.example.com"), "Caddy matches hosts in any case");
    assert.isFalse(names(config, "example.com"));
    assert.isFalse(names(config, "app.example.co"));
    assert.isTrue(names(config, "*.zone.example.org"));
    assert.isFalse(names(config, "zone.example.org"));
  });

  plain("lifts only what the pass's render left out and Caddy runs nowhere", () => {
    const fence = (value: string, revision: number) =>
      ({ kind: "address", value, revision }) as const;
    const running = '{"dial":"10.42.1.3:80"}';
    assert.deepStrictEqual(
      lifted([fence("10.42.1.2", 4), fence("10.42.1.3", 4), fence("10.42.1.4", 5)], 4, running),
      [fence("10.42.1.2", 4)],
      "one named by what runs stays; one dropped after the pass's snapshot stays",
    );
    assert.deepStrictEqual(lifted([fence("10.42.1.3", 4)], 4, null), [fence("10.42.1.3", 4)]);
  });
});

layer(TestStore.platform, { buildPerTest: true })("gateway fences", (it) => {
  describe("addresses", () => {
    it.effect(
      "keeps a deleted server's address from another organisation until Caddy drops it",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const projects = yield* Projects;
        const old = yield* httpUnit(scene.admin, scene.org, "retired");
        yield* served(scene, old, "retired.example.com");
        yield* refuseDropping("retired.example.com");
        yield* TestCatalog.retire(old.unit.id);
        const stale = yield* caddySync.reconcileNow;
        assert.strictEqual(stateOf(stale), "rejected");
        assert.deepStrictEqual(stale.fenced, { addresses: 1, hostnames: 1 });
        const applied = yield* TestCatalog.lastAppliedCaddyConfig;
        const running = GatewayConfig.canonical(applied);
        assert.include(running, `"${old.unit.bridgeIp}:8080"`, "Caddy still routes there");

        yield* projects.delete(scene.admin, old.unit.projectId);
        const elsewhere = yield* otherOrg(scene, "next-org");
        const next = yield* httpUnit(scene.admin, elsewhere.id, "replacement");
        assert.notStrictEqual(next.unit.bridgeIp, old.unit.bridgeIp);
        const [oldSubnet, nextSubnet] = Arr.map([old, next], ({ unit }) =>
          Arr.take(unit.bridgeIp.split("."), 3).join("."),
        );
        assert.notStrictEqual(nextSubnet, oldSubnet, "the old /24 waits as well");

        const synced = yield* accepting;
        assert.deepStrictEqual(synced.fenced, { addresses: 0, hostnames: 0 });
        const after = yield* httpUnit(scene.admin, elsewhere.id, "after");
        assert.strictEqual(after.unit.bridgeIp, old.unit.bridgeIp, "freed once Caddy let go");
      }),
    );

    it.effect(
      "keeps the address a released domain routed to past the server's delete",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const old = yield* httpUnit(scene.admin, scene.org, "first");
        const domain = yield* served(scene, old, "first.example.com");
        yield* refuseDropping("first.example.com");
        yield* domains.release(scene.admin, old.unit.id, domain.id);
        yield* (yield* CaddySync).reconcileNow;
        // No claim is left when the server goes: what Caddy still routes is all that holds it.
        yield* TestCatalog.retire(old.unit.id);
        const filled = old.unit.bridgeIp.split(".");
        const network = Arr.take(filled, 3).join(".");
        yield* fill(old.unit.projectId, network, Number(filled[3]) + 1);
        const exhausted = yield* conflictDetail(
          (yield* Units).create(scene.admin, old.unit.projectId, { name: "next", kind: "app" }),
        );
        assert.deepStrictEqual(exhausted, {
          tag: "Conflict",
          code: "subnet_exhausted",
          detail:
            "No address is free in this project. 1 waits for old gateway routes to be removed. " +
            "Ask your node admin to check the gateway.",
        });

        yield* accepting;
        const next = yield* (yield* Units).create(scene.admin, old.unit.projectId, {
          name: "next",
          kind: "app",
        });
        assert.strictEqual(next.bridgeIp, old.unit.bridgeIp);
      }),
    );

    it.effect(
      "keeps an address fenced when the gateway restarts during a read that left it out",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const control = yield* FakeCaddy.FakeCaddyControl;
        const old = yield* httpUnit(scene.admin, scene.org, "old");
        yield* served(scene, old, "old.example.com");
        yield* refuseDropping("old.example.com");
        yield* TestCatalog.retire(old.unit.id);
        // The gateway stops routing the address, and its restart resumes the config that does.
        yield* control.tamper("{}");
        yield* control.duringRead(Effect.andThen(control.resume, caddySync.forget));
        const status = yield* caddySync.reconcileNow;
        assert.deepStrictEqual(status.fenced, { addresses: 1, hostnames: 1 });
        const next = yield* httpUnit(scene.admin, scene.org, "next", old.unit.projectId);
        assert.notStrictEqual(next.unit.bridgeIp, old.unit.bridgeIp);

        const synced = yield* accepting;
        assert.deepStrictEqual(synced.fenced, { addresses: 0, hostnames: 0 });
      }),
    );

    it.effect(
      "keeps an address fenced when the gateway restarts while its release waits to be saved",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const control = yield* FakeCaddy.FakeCaddyControl;
        const commits = yield* CommitCoordinator;
        const old = yield* httpUnit(scene.admin, scene.org, "old");
        yield* served(scene, old, "old.example.com");
        yield* refuseDropping("old.example.com");
        yield* TestCatalog.retire(old.unit.id);
        const holding = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(
          commits.commit(
            Deferred.succeed(holding, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({ result: undefined }),
            ),
          ),
        );
        yield* Deferred.await(holding);
        yield* control.tamper("{}");
        const passing = yield* Effect.forkChild(caddySync.reconcileNow);
        // The pass read what the gateway runs, and now waits for its turn to write.
        yield* TestClock.adjust("1 millis");
        yield* control.resume;
        yield* caddySync.forget;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        const status = yield* Fiber.join(passing);
        assert.deepStrictEqual(status.fenced, { addresses: 1, hostnames: 1 });
        const fences = yield* select`SELECT value FROM gateway_fence WHERE kind = 'address'`;
        assert.deepStrictEqual(fences, [[old.unit.bridgeIp]]);
      }),
    );

    it.effect(
      "hands a never-routed server's address straight back",
      onGateway(function* (scene) {
        const routed = yield* httpUnit(scene.admin, scene.org, "routed");
        yield* served(scene, routed, "routed.example.com");
        yield* refuseDropping("never.example.com");
        const quiet = yield* httpUnit(scene.admin, scene.org, "quiet", routed.unit.projectId);
        yield* TestCatalog.retire(quiet.unit.id);
        const status = yield* (yield* CaddySync).reconcileNow;
        assert.deepStrictEqual(status.fenced, { addresses: 0, hostnames: 0 });
        const next = yield* httpUnit(scene.admin, scene.org, "next", routed.unit.projectId);
        assert.strictEqual(next.unit.bridgeIp, quiet.unit.bridgeIp);
      }),
    );

    it.effect("holds a fence across a restart until a Caddy that answers runs without it", () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const dns = emptyDns();
        const first = yield* Effect.gen(function* () {
          const world = yield* TestAccess.bootstrapped;
          const scene = { ...world, ...dns };
          const old = yield* httpUnit(scene.admin, scene.org, "old");
          yield* served(scene, old, "old.example.com");
          yield* refuseDropping("old.example.com");
          yield* TestCatalog.retire(old.unit.id);
          yield* (yield* CaddySync).reconcileNow;
          return { scene, old };
        }).pipe(TestStore.boot(stack(directory, dns)));

        // The node comes back with its gateway not answering: nothing was read back yet.
        yield* Effect.gen(function* () {
          const { scene, old } = first;
          const units = yield* Units;
          const before = yield* units.create(scene.admin, old.unit.projectId, {
            name: "before",
            kind: "app",
          });
          assert.notStrictEqual(before.bridgeIp, old.unit.bridgeIp);

          yield* (yield* FakeCaddy.FakeCaddyControl).setOffline(false);
          const status = yield* (yield* CaddySync).reconcileNow;
          assert.deepStrictEqual(status.fenced, { addresses: 0, hostnames: 0 });
          const after = yield* units.create(scene.admin, old.unit.projectId, {
            name: "after",
            kind: "app",
          });
          assert.strictEqual(after.bridgeIp, old.unit.bridgeIp);
        }).pipe(TestStore.boot(stack(directory, dns, { caddy: { offline: true } })));
      }),
    );
  });

  describe("unreachable", () => {
    // "Holds a fence across a restart" never forces a pass while Caddy is down: this row does.
    it.effect(
      "lifts nothing on a pass that could not read Caddy back",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const control = yield* FakeCaddy.FakeCaddyControl;
        const units = yield* Units;
        const old = yield* httpUnit(scene.admin, scene.org, "old");
        yield* served(scene, old, "old.example.com");
        // Caddy keeps serving what it runs; its admin socket stops answering.
        yield* control.setOffline(true);
        yield* TestCatalog.retire(old.unit.id);
        for (const pass of [1, 2, 3]) {
          const status = yield* caddySync.reconcileNow;
          assert.strictEqual(stateOf(status), "unreachable", `pass ${pass}`);
          assert.deepStrictEqual(status.fenced, { addresses: 1, hostnames: 1 }, `pass ${pass}`);
        }
        const next = yield* units.create(scene.admin, old.unit.projectId, {
          name: "next",
          kind: "app",
        });
        assert.notStrictEqual(next.bridgeIp, old.unit.bridgeIp, "Caddy may still route there");
        const elsewhere = yield* otherOrg(scene, "next-org");
        const theirs = yield* httpUnit(scene.admin, elsewhere.id, "theirs");
        const waiting = yield* claimAndPoint(scene, theirs, "old.example.com");
        assert.notStrictEqual(waiting.state, "active", "the name waits on the fence");
        // It answers again, still running the old route: the fence holds until it is pushed over.
        yield* control.setOffline(false);
        const synced = yield* caddySync.reconcileNow;
        assert.strictEqual(stateOf(synced), "synced");
        assert.deepStrictEqual(synced.fenced, { addresses: 0, hostnames: 0 });
        const after = yield* units.create(scene.admin, old.unit.projectId, {
          name: "after",
          kind: "app",
        });
        assert.strictEqual(after.bridgeIp, old.unit.bridgeIp);
      }),
    );
  });

  describe("hostnames", () => {
    it.effect(
      "serves a released name to another organisation only once Caddy drops it",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const first = yield* httpUnit(scene.admin, scene.org, "seller");
        const sold = yield* served(scene, first, "shop.example.com");
        yield* refuseDropping("shop.example.com");
        yield* domains.release(scene.admin, first.unit.id, sold.id);
        const status = yield* (yield* CaddySync).reconcileNow;
        assert.strictEqual(stateOf(status), "rejected");

        const buyer = yield* otherOrg(scene, "buyer-org");
        const second = yield* httpUnit(scene.admin, buyer.id, "buyer");
        const bought = yield* claimAndPoint(scene, second, "shop.example.com");
        assert.strictEqual(bought.state, "waiting_for_dns", "Caddy still routes it to the seller");

        yield* accepting;
        const now = yield* domains.checkDns(bought.domain.id);
        assert.strictEqual(now, "active");
      }),
    );

    it.effect(
      "fences a served claim that moves, as one that goes",
      onGateway(function* (scene) {
        const first = yield* httpUnit(scene.admin, scene.org, "first");
        const second = yield* httpUnit(scene.admin, scene.org, "second", first.unit.projectId);
        const domain = yield* served(scene, first, "moving.example.com");
        yield* TestStore.write(
          WriteSql.use(
            (sql) =>
              sql`UPDATE domain_claim SET port_id = ${second.port.id} WHERE id = ${domain.id}`,
          ),
        );
        const fences = yield* select`SELECT kind, value FROM gateway_fence ORDER BY kind`;
        assert.deepStrictEqual(fences, [
          ["address", first.unit.bridgeIp],
          ["hostname", "moving.example.com"],
        ]);
      }),
    );

    it.effect(
      "waits on a fenced name that covers or is covered by the claim",
      onGateway(function* (scene) {
        const fence = (value: string) =>
          TestStore.write(
            WriteSql.use(
              (sql) => sql`
                    INSERT INTO gateway_fence (kind, value, revision)
                    SELECT 'hostname', ${value}, gateway_revision + 100 FROM installation
                  `,
            ),
          );
        yield* fence("*.wild.example.com");
        yield* fence("api.zone.example.org");
        const target = yield* httpUnit(scene.admin, scene.org, "web");
        const under = yield* claimAndPoint(scene, target, "a.wild.example.com");
        assert.strictEqual(under.state, "waiting_for_dns");
        const integration = yield* TestCatalog.cloudflare(scene, scene.org, "zone.example.org");
        const over = yield* claimAndPoint(scene, target, "*.zone.example.org", integration.id);
        assert.strictEqual(over.state, "waiting_for_dns");
        const apart = yield* claimAndPoint(scene, target, "other.example.com");
        assert.strictEqual(apart.state, "active");
      }),
    );
  });

  describe("networks", () => {
    it.effect(
      "hands a deleted project's /24 on only once the engine let go of its bridge",
      TestCatalog.catalogTest(function* (world) {
        const projects = yield* Projects;
        const bridges = yield* TestProjectNetworks;
        const make = (name: string) => projects.create(world.admin, world.org, { name });

        const gone = yield* make("gone");
        yield* bridges.make(gone.id, gone.subnet);
        yield* projects.delete(world.admin, gone.id);
        const reused = yield* make("reused");
        assert.strictEqual(reused.subnet, gone.subnet, "an empty bridge goes, its /24 with it");
        const left = yield* bridges.bridges;
        assert.deepStrictEqual(left, []);

        const busy = yield* make("busy");
        yield* bridges.make(busy.id, busy.subnet);
        yield* bridges.attach(busy.id);
        yield* projects.delete(world.admin, busy.id);
        const beside = yield* make("beside");
        assert.notStrictEqual(beside.subnet, busy.subnet, "a container still sits on it");

        const unread = yield* make("unread");
        yield* projects.delete(world.admin, unread.id);
        yield* bridges.setOffline(true);
        const blind = yield* make("blind");
        assert.notStrictEqual(blind.subnet, unread.subnet, "the engine may still have its bridge");

        yield* fillSlots(world.org);
        const unreadable = yield* conflictDetail(make("full"));
        assert.deepStrictEqual(unreadable, {
          tag: "Conflict",
          code: "subnet_exhausted",
          detail:
            "No network is available on this node. The engine is not answering, so 2 from deleted " +
            "projects cannot be checked.",
        });
        yield* bridges.setOffline(false);
        const last = yield* make("last");
        assert.strictEqual(
          last.subnet,
          unread.subnet,
          "read again, the engine has no bridge on it",
        );
        const busyLeft = yield* conflictDetail(make("full"));
        assert.deepStrictEqual(busyLeft, {
          tag: "Conflict",
          code: "subnet_exhausted",
          detail:
            "No network is available on this node. Containers of deleted projects still use 1.",
        });
      }),
    );

    it.effect(
      "says a /24 waits on the gateway when that is why none is free",
      onGateway(function* (scene) {
        const old = yield* httpUnit(scene.admin, scene.org, "old");
        yield* served(scene, old, "old.example.com");
        yield* refuseDropping("old.example.com");
        yield* TestCatalog.retire(old.unit.id);
        const projects = yield* Projects;
        yield* projects.delete(scene.admin, old.unit.projectId);
        yield* fillSlots(scene.org);
        const full = yield* conflictDetail(projects.create(scene.admin, scene.org, { name: "x" }));
        assert.deepStrictEqual(full, {
          tag: "Conflict",
          code: "subnet_exhausted",
          detail:
            "No network is available on this node. 1 waits for old gateway routes to be removed. " +
            "Ask your node admin to check the gateway.",
        });
      }),
    );
  });
});
