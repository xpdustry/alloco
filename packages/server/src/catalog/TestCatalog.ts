import type { Access, Gateway, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as AccessLayer from "#access/AccessLayer.ts";
import { Authorizer } from "#access/Authorizer.ts";
import { Organisations } from "#access/OrganisationService.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ALLOCO_PORT, BUDGET, CHEAP_PASSWORD_HASH, bootstrapped } from "#access/TestAccess.ts";
import type * as CaddySync from "#domains/CaddySync.ts";
import * as DnsCheck from "#domains/DnsCheck.ts";
import { Domains } from "#domains/DomainService.ts";
import * as DomainsLayer from "#domains/DomainsLayer.ts";
import * as FakeCaddy from "#domains/FakeCaddy.ts";
import * as FakeCloudflareDns from "#domains/FakeCloudflareDns.ts";
import * as NodeIdentity from "#domains/NodeIdentity.ts";
import * as TestCloudflare from "#domains/TestCloudflare.ts";
import * as CommitHooks from "#store/CommitHooks.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import * as CatalogLayer from "./CatalogLayer.ts";
import * as HostPorts from "./HostPorts.ts";
import { Integrations } from "./IntegrationService.ts";
import { Projects } from "./ProjectService.ts";
import * as TestHostPorts from "./TestHostPorts.ts";
import * as TestProjectNetworks from "./TestProjectNetworks.ts";
import { fetchUnit } from "./UnitRows.ts";
import { retireUnit, Units } from "./UnitService.ts";

export const NODE_IP = "203.0.113.7";
export const NODE_NAME = "test-node";

type TxtRecords = Map<string, ReadonlyArray<ReadonlyArray<string>>>;

const answer = <A>(hostname: string, found: ReadonlyArray<A>) =>
  found.length === 0
    ? Promise.reject(Object.assign(new Error(hostname), { code: "ENOTFOUND" }))
    : Promise.resolve(found);

const resolverOf = (
  records: Map<string, ReadonlyArray<string>>,
  txt: TxtRecords,
  failing: ReadonlySet<string>,
  hanging: ReadonlySet<string>,
): DnsCheck.Resolver => {
  const heard = <A>(hostname: string, found: ReadonlyArray<A>) =>
    hanging.has(hostname) ? Effect.runPromise(Effect.never) : answer(hostname, found);
  const asked = <A>(hostname: string, found: ReadonlyArray<A>) =>
    failing.has(hostname)
      ? Promise.reject(Object.assign(new Error(hostname), { code: "ESERVFAIL" }))
      : heard(hostname, found);
  const lookup = (family: "v4" | "v6") => (hostname: string) =>
    asked(
      hostname,
      Arr.filter(records.get(hostname) ?? [], (address) =>
        family === "v6" ? address.includes(":") : !address.includes(":"),
      ),
    );
  // No name here has a nameserver, so every answer comes from the first recursive resolver.
  return {
    resolve4: lookup("v4"),
    resolve6: lookup("v6"),
    resolveTxt: (hostname) => asked(hostname, txt.get(hostname) ?? []),
    resolveNs: (hostname) => heard(hostname, []),
    resolveCname: (hostname) => heard(hostname, []),
  };
};

export const asHttp = (domain: Gateway.Domain) =>
  domain.kind === "http" ? domain : assert.fail("Expected an HTTP domain");

export const asDirect = (domain: Gateway.Domain) =>
  domain.kind === "direct" ? domain : assert.fail("Expected a direct domain");

export const pointHere = (dns: Dns, claimed: Gateway.Domain) => {
  const domain = asHttp(claimed);
  const probe = domain.hostname.startsWith("*.")
    ? `alloco-dns-check.${domain.hostname.slice(2)}`
    : domain.hostname;
  dns.records.set(probe, [NODE_IP]);
  dns.txt.set(domain.verification.name, [
    ...(dns.txt.get(domain.verification.name) ?? []),
    [domain.verification.value],
  ]);
};

export const gateway = (options: {
  readonly adminSocket: string;
  readonly panelPort: number;
  readonly records: Map<string, ReadonlyArray<string>>;
  readonly txt?: TxtRecords;
  /** Names whose lookups fail, as a resolver that cannot be reached would have them. */
  readonly failing?: ReadonlySet<string>;
  /** Names nobody ever answers a question about. */
  readonly hanging?: ReadonlySet<string>;
  readonly caddy?: FakeCaddy.FakeCaddyOptions;
  readonly panelHostnames?: ReadonlyArray<string>;
  readonly lookEvery?: Duration.Duration | null;
  /** Off unless a test needs the periodic pass: every `TestClock` jump would replay it otherwise. */
  readonly checkEvery?: Duration.Duration | null;
  readonly readOverlay?: CaddySync.CaddySyncOptions["readOverlay"];
}) =>
  DomainsLayer.layer({
    adminSocket: options.adminSocket,
    panelPort: options.panelPort,
    cloudflareEvery: null,
    dnsEvery: null,
    lookEvery: options.lookEvery ?? null,
    checkEvery: options.checkEvery ?? null,
    ...(options.panelHostnames === undefined ? {} : { panelHostnames: options.panelHostnames }),
    ...(options.readOverlay === undefined ? {} : { readOverlay: options.readOverlay }),
  }).pipe(
    Layer.provideMerge(
      DnsCheck.layer({
        nodeAddresses: [NODE_IP],
        connect: () =>
          resolverOf(
            options.records,
            options.txt ?? new Map(),
            options.failing ?? new Set(),
            options.hanging ?? new Set(),
          ),
      }),
    ),
    Layer.provideMerge(NodeIdentity.layer({ name: NODE_NAME, addresses: [NODE_IP] })),
    Layer.provideMerge(FakeCaddy.layer(options.caddy)),
    Layer.provideMerge(TestCloudflare.layer()),
  );

const toRing = Layer.effect(
  CommitHooks.CommitHooks,
  Effect.map(EventBus.EventBus, (bus) => CommitHooks.CommitHooks.of({ onEvents: bus.publish })),
);

export const hostPorts = Layer.unwrap(
  Effect.map(TestHostPorts.TestHostPorts, (held) => HostPorts.layer(held.inUse)),
).pipe(Layer.provideMerge(TestHostPorts.layer), Layer.provideMerge(TestProjectNetworks.layer));

export const zone = (
  directory: string,
  options: EventBus.Options,
  cloudflare: FakeCloudflareDns.FakeCloudflareDnsOptions = {},
) => {
  const ring = EventBus.layer(options);
  return CatalogLayer.layer.pipe(
    Layer.provideMerge(FakeCloudflareDns.layer(cloudflare)),
    Layer.provideMerge(hostPorts),
    Layer.provideMerge(
      AccessLayer.layer({ passwordHash: CHEAP_PASSWORD_HASH, allocoPort: ALLOCO_PORT }),
    ),
    Layer.provideMerge(Secrets.layer),
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(TestStore.database(directory, toRing.pipe(Layer.provide(ring)))),
    Layer.provideMerge(ring),
  );
};

type World = Effect.Success<typeof bootstrapped>;

type Scenario<A, Eff extends Effect.Effect<unknown, unknown, unknown>> = (
  scene: A,
) => Generator<Eff, void, unknown>;

export const world = Effect.fn("TestCatalog.world")(function* <A, E, R>(
  test: (scene: World) => Effect.Effect<A, E, R>,
) {
  const directory = yield* TestStore.dataDir;
  return yield* Effect.flatMap(bootstrapped, test).pipe(TestStore.boot(zone(directory, {})));
});

export const catalogTest =
  <Eff extends Effect.Effect<unknown, unknown, unknown>>(test: Scenario<World, Eff>) =>
  () =>
    world(Effect.fnUntraced(test));

interface Dns {
  readonly records: Map<string, ReadonlyArray<string>>;
  readonly txt: TxtRecords;
  readonly failing: Set<string>;
  readonly hanging: Set<string>;
  readonly overlay: { current: Option.Option<string> | { readonly unreadable: string } };
}

export type Scene = World & Dns;

export const emptyDns = (): Dns => ({
  records: new Map(),
  txt: new Map(),
  failing: new Set(),
  hanging: new Set(),
  overlay: { current: Option.none() },
});

type GatewayOptions = Pick<Parameters<typeof gateway>[0], "checkEvery" | "panelHostnames">;
export const PANEL_PORT = 4100;

export const stack = (
  directory: string,
  dns: Dns,
  options: GatewayOptions & {
    readonly caddy?: FakeCaddy.FakeCaddyOptions;
    readonly cloudflare?: FakeCloudflareDns.FakeCloudflareDnsOptions;
  } = {},
) =>
  gateway({
    adminSocket: "/run/alloco/gateway/admin.sock",
    panelPort: PANEL_PORT,
    ...dns,
    ...options,
    readOverlay: Effect.suspend(() => {
      const { current } = dns.overlay;
      return "unreadable" in current
        ? Effect.fail({ message: current.unreadable })
        : Effect.succeed(Option.map(current, (text) => new TextEncoder().encode(text)));
    }),
  }).pipe(Layer.provideMerge(zone(directory, {}, options.cloudflare)));

/** Fresh database and DNS per test, after Caddy has accepted the boot config. */
export const gatewayTest =
  (options: GatewayOptions = {}) =>
  <Eff extends Effect.Effect<unknown, unknown, unknown>>(
    test: Scenario<Scene, Eff>,
    cloudflare: FakeCloudflareDns.FakeCloudflareDnsOptions = {},
  ) =>
    Effect.fnUntraced(function* () {
      const directory = yield* TestStore.dataDir;
      const dns = emptyDns();
      yield* Effect.gen(function* () {
        const world = yield* bootstrapped;
        const boot = yield* (yield* FakeCaddy.FakeCaddyControl).nextAttempt;
        assert.strictEqual(boot.outcome, "applied");
        yield* test({ ...world, ...dns });
      }).pipe(TestStore.boot(stack(directory, dns, { ...options, cloudflare })));
    });

/** A unit with one HTTP port, in `project` or a new project of `org`. */
export const httpUnit = Effect.fn("TestCatalog.httpUnit")(function* (
  principal: Principal,
  org: Ids.OrgId,
  name = "web",
  project?: Ids.ProjectId,
) {
  const units = yield* Units;
  const projectId =
    project ?? (yield* (yield* Projects).create(principal, org, { name: `${name}-project` })).id;
  const unit = yield* units.create(principal, projectId, { name, kind: "app" });
  const port = yield* units.addPort(principal, unit.id, {
    containerPort: 8080,
    protocol: "tcp",
    http: true,
  });
  return { unit, port };
});

/** A game unit whose TCP port is published on host port 30000; `web` adds an HTTP port. */
export const gameUnit = Effect.fn("TestCatalog.gameUnit")(function* (
  scene: Scene,
  org: Ids.OrgId = scene.org,
  web: boolean = false,
) {
  const units = yield* Units;
  yield* (yield* Organisations).addPortRange(scene.admin, org, {
    fromPort: 30_000,
    toPort: 30_100,
  });
  const { id } = yield* (yield* Projects).create(scene.admin, org, { name: "game-project" });
  const unit = yield* units.create(scene.admin, id, { name: "lobby", kind: "app" });
  const port = yield* units.addPort(scene.admin, unit.id, {
    containerPort: 25_565,
    protocol: "tcp",
    hostPort: 30_000,
  });
  const http = web
    ? yield* units.addPort(scene.admin, unit.id, {
        containerPort: 8080,
        protocol: "tcp",
        http: true,
      })
    : null;
  return { unit, port, http };
});

export type Target = Effect.Success<ReturnType<typeof httpUnit>>;

export const TOKEN = "cf-token-0123456789abcdef";
export const OTHER_TOKEN = "cf-token-fedcba9876543210";

export const cloudflare = (
  scene: World,
  org: Ids.OrgId = scene.org,
  address = "example.com",
  token = TOKEN,
  name = "Cloudflare " + address,
) =>
  Effect.flatMap(Integrations, (integrations) =>
    integrations.create(scene.admin, org, {
      name,
      kind: "cloudflare",
      address,
      credential: Redacted.make(token),
    }),
  );

export const claim = Effect.fn("TestCatalog.claim")(function* (
  scene: World,
  target: Target,
  hostname: string,
  more: Gateway.DomainUpdate = {},
) {
  const { domain } = yield* (yield* Domains).claim(scene.admin, target.unit.id, {
    portId: target.port.id,
    hostname,
    ...more,
  });
  return asHttp(domain);
});

/** Claims `hostname` on the unit's port and points its DNS here: `checkDns` then says its state. */
export const claimAndPoint = Effect.fn("TestCatalog.claimAndPoint")(function* (
  scene: Scene,
  target: Target,
  hostname: string,
  dnsIntegrationId?: Ids.IntegrationId,
) {
  const domains = yield* Domains;
  const domain = yield* claim(
    scene,
    target,
    hostname,
    dnsIntegrationId === undefined ? {} : { dnsIntegrationId },
  );
  pointHere(scene, domain);
  return { domain, state: yield* domains.checkDns(domain.id) };
});

export const direct = Effect.fn("TestCatalog.direct")(function* (
  scene: World,
  game: Target,
  hostname: string,
  integration: Ids.IntegrationId,
) {
  const { domain } = yield* (yield* Domains).claim(scene.admin, game.unit.id, {
    portId: game.port.id,
    hostname,
    dnsIntegrationId: integration,
  });
  return asDirect(domain);
});

export const otherOrg = (scene: World, name: string) =>
  Effect.flatMap(Organisations, (organisations) =>
    organisations.create(scene.admin, { name, budget: BUDGET }),
  );

export const lastAppliedCaddyConfig = Effect.flatMap(FakeCaddy.FakeCaddyControl, (control) =>
  Effect.map(control.applied, (all) => all.at(-1)),
);

/** Runs `retireUnit` directly in catalog tests without the operation runner. */
export const retire = Effect.fn("TestCatalog.retire")(function* (
  unit: Ids.UnitId,
  actor: Access.Actor = "system",
) {
  const authorizer = yield* Authorizer;
  yield* authorizer.runSystem(
    "test retirement",
    "unit.delete",
    { unit },
    Effect.fn("TestCatalog.retireBody")(function* () {
      const located = yield* fetchUnit(unit);
      const now = yield* Clock.currentTimeMillis;
      const { events } = yield* retireUnit(located, actor, now);
      return { result: undefined, events };
    }),
  );
});
