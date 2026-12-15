import type { Ids } from "@alloco/contract";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AccessLayer from "#access/AccessLayer.ts";
import { Authorizer } from "#access/Authorizer.ts";
import { Organisations } from "#access/Organisations.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ALLOCO_PORT, BUDGET, CHEAP_PASSWORD_HASH, bootstrapped } from "#access/TestAccess.ts";
import * as EventBus from "#events/EventBus.ts";
import type * as CaddySync from "#gateway/CaddySync.ts";
import * as FakeCaddy from "#gateway/FakeCaddy.ts";
import * as FakeCloudflareDns from "#gateway/FakeCloudflareDns.ts";
import * as TestCloudflare from "#gateway/TestCloudflare.ts";
import * as CommitHooks from "#store/CommitHooks.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import * as CatalogLayer from "./CatalogLayer.ts";
import * as DnsCheck from "./DnsCheck.ts";
import * as GatewayLayer from "./GatewayLayer.ts";
import * as HostPorts from "./HostPorts.ts";
import * as NodeIdentity from "./NodeIdentity.ts";
import { Projects } from "./Projects.ts";
import * as TestHostPorts from "./TestHostPorts.ts";
import * as TestProjectNetworks from "./TestProjectNetworks.ts";
import { fetchUnit } from "./UnitRows.ts";
import { retireUnit, Units } from "./Units.ts";

export const NODE_IP = "203.0.113.7";
export const NODE_NAME = "test-node";

export type TxtRecords = Map<string, ReadonlyArray<ReadonlyArray<string>>>;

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

const isHttp = <D extends { readonly kind: "http" | "direct" }>(
  domain: D,
): domain is Extract<D, { readonly kind: "http" }> => domain.kind === "http";

/** Narrows a domain a test claimed on an HTTP port. */
export const asHttp = <D extends { readonly kind: "http" | "direct"; readonly hostname: string }>(
  domain: D,
): Extract<D, { readonly kind: "http" }> =>
  isHttp(domain) ? domain : assert.fail(`${domain.hostname} is a direct domain`);

export const pointHere = (
  dns: { readonly records: Map<string, ReadonlyArray<string>>; readonly txt: TxtRecords },
  claimed:
    | {
        readonly kind: "http";
        readonly hostname: string;
        readonly verification: { readonly name: string; readonly value: string };
      }
    | { readonly kind: "direct"; readonly hostname: string },
) => {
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
  GatewayLayer.layer({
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

const bare = Effect.fn("TestCatalog.bare")(function* <A, E, R>(
  test: Effect.Effect<A, E, R>,
  ring: EventBus.Options = {},
) {
  const directory = yield* TestStore.dataDir;
  return yield* test.pipe(TestStore.boot(zone(directory, ring)));
});

export interface World {
  readonly admin: Principal;
  readonly org: Ids.OrgId;
}

export const world = <A, E, R>(
  test: (world: World) => Effect.Effect<A, E, R>,
  ring?: EventBus.Options,
) => bare(Effect.flatMap(bootstrapped, test), ring);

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

export const otherOrg = (scene: World, name: string) =>
  Effect.flatMap(Organisations, (organisations) =>
    organisations.create(scene.admin, { name, budget: BUDGET }),
  );

export const lastAppliedCaddyConfig = Effect.flatMap(FakeCaddy.FakeCaddyControl, (control) =>
  Effect.map(control.applied, (all) => all.at(-1)),
);

/** Runs `retireUnit` directly in catalog tests without the operation runner. */
export const retire = Effect.fn("TestCatalog.retire")(function* (unit: Ids.UnitId) {
  const authorizer = yield* Authorizer;
  yield* authorizer.runSystem(
    "test retirement",
    "unit.delete",
    { unit },
    Effect.fn("TestCatalog.retireBody")(function* () {
      const located = yield* fetchUnit(unit);
      const now = yield* Clock.currentTimeMillis;
      const { events } = yield* retireUnit(located, now);
      return { result: undefined, events };
    }),
  );
});
