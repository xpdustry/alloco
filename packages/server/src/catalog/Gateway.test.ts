import { Access, Ids } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import { Organisations } from "#access/Organisations.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { join, refusal, select } from "#access/TestAccess.ts";
import { EventBus } from "#events/EventBus.ts";
import { Caddy } from "#gateway/Caddy.ts";
import { CaddySync, stateOf } from "#gateway/CaddySync.ts";
import { GatewayCertificates } from "#gateway/Certificates.ts";
import * as GatewayConfig from "#gateway/Config.ts";
import * as FakeCaddy from "#gateway/FakeCaddy.ts";
import * as TestCloudflare from "#gateway/TestCloudflare.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { Secrets } from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import { Domains } from "./Domains.ts";
import { Integrations } from "./Integrations.ts";
import { Projects } from "./Projects.ts";
import * as TestCatalog from "./TestCatalog.ts";
import { Units } from "./Units.ts";

const ADMIN_SOCKET = "/run/alloco/gateway/admin.sock";
const PANEL_PORT = 4100;
const { NODE_IP } = TestCatalog;
const TOKEN = "cf-token-0123456789abcdef";
/** Where `ALLOCO_ORIGINS` serves the panel in these tests, beside loopback. */
const ORIGINS = ["https://console.example.net", "http://127.0.0.1:4100"];

const decodeVersion = Schema.decodeUnknownEffect(Ids.SecretVersionId);
const decodeConfig = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

/** The value at `path` inside parsed JSON; array items by index. */
const at = (value: unknown, ...path: ReadonlyArray<string | number>): unknown =>
  Arr.reduce(path, value, (current, key) => {
    if (typeof key === "number") return Arr.isArray(current) ? current[key] : undefined;
    return Predicate.isReadonlyObject(current) && !Arr.isArray(current)
      ? Object.entries(current).find(([name]) => name === key)?.[1]
      : undefined;
  });

const routesOf = (config: unknown): ReadonlyArray<unknown> => {
  const routes = at(config, "apps", "http", "servers", "alloco", "routes");
  return Arr.isArray(routes) ? routes : [];
};

const hostsOf = (route: unknown) => at(route, "match", 0, "host");

/** The token a config's panel route proves its requests with. */
const proxyTokenOf = (config: unknown) =>
  at(
    routesOf(config).find(
      (route) => at(route, "handle", 0, "upstreams", 0, "dial") === `127.0.0.1:${PANEL_PORT}`,
    ),
    "handle",
    0,
    "headers",
    "request",
    "set",
    GatewayConfig.PROXY_TOKEN_HEADER,
    0,
  );

const listOf = (value: unknown): ReadonlyArray<unknown> => (Arr.isArray(value) ? value : []);

/** `gateway-overlay.json` as the node reads it: its bytes, none, or why it cannot be read. */
interface OverlayFile {
  current: Option.Option<string> | { readonly unreadable: string };
}

const stack = (directory: string, dns: Dns, caddy: FakeCaddy.FakeCaddyOptions = {}) =>
  TestCatalog.gateway({
    adminSocket: ADMIN_SOCKET,
    panelPort: PANEL_PORT,
    records: dns.records,
    txt: dns.txt,
    caddy,
    panelHostnames: Arr.map(ORIGINS, (origin) => new URL(origin).hostname),
    // The gateway's own tests keep its periodic pass, which brings back what nobody asked for.
    checkEvery: Duration.seconds(30),
    readOverlay: Effect.suspend(() => {
      const { current } = dns.overlay;
      return "unreadable" in current
        ? Effect.fail({ message: current.unreadable })
        : Effect.succeed(Option.map(current, (text) => new TextEncoder().encode(text)));
    }),
  }).pipe(Layer.provideMerge(TestCatalog.zone(directory, {})));

interface Dns {
  readonly records: Map<string, ReadonlyArray<string>>;
  readonly txt: TestCatalog.TxtRecords;
  readonly overlay: OverlayFile;
}

interface Scene extends TestCatalog.World, Dns {
  readonly directory: string;
}

const emptyDns = (): Dns => ({
  records: new Map(),
  txt: new Map(),
  overlay: { current: Option.none() },
});

/** A bootstrapped node with the gateway wired to a fake Caddy, which has taken its boot push. */
const onGateway = Effect.fn("GatewayTest.onGateway")(function* <A, E, R>(
  test: (scene: Scene) => Effect.Effect<A, E, R>,
) {
  const directory = yield* TestStore.dataDir;
  const dns = emptyDns();
  return yield* Effect.gen(function* () {
    const world = yield* TestAccess.bootstrapped;
    const boot = yield* (yield* FakeCaddy.FakeCaddyControl).nextAttempt;
    assert.strictEqual(boot.outcome, "applied");
    return yield* test({ ...world, ...dns, directory });
  }).pipe(TestStore.boot(stack(directory, dns)));
});

/**
 * Runs `setup` on a fresh node, restarts it, and runs `test` once the new Caddy sync has made its
 * boot push: no wake is left over, so whatever Caddy is sent next, `test` caused.
 */
const acrossRestart = Effect.fn("GatewayTest.acrossRestart")(function* <S, A, E1, E2, R1, R2>(
  setup: (scene: Scene) => Effect.Effect<S, E1, R1>,
  test: (scene: Scene, setUp: S) => Effect.Effect<A, E2, R2>,
) {
  const directory = yield* TestStore.dataDir;
  const dns = emptyDns();
  const first = yield* Effect.gen(function* () {
    const world = yield* TestAccess.bootstrapped;
    const scene = { ...world, ...dns, directory };
    return { scene, setUp: yield* setup(scene) };
  }).pipe(TestStore.boot(stack(directory, dns)));
  return yield* Effect.gen(function* () {
    const boot = yield* (yield* FakeCaddy.FakeCaddyControl).nextAttempt;
    assert.strictEqual(boot.outcome, "applied");
    return yield* test(first.scene, first.setUp);
  }).pipe(TestStore.boot(stack(directory, dns)));
});

/** A unit with one HTTP port, in a new project of `org`. */
const httpUnit = Effect.fn("GatewayTest.httpUnit")(function* (
  principal: TestAccess.World["admin"],
  org: Ids.OrgId,
  name = "web",
) {
  const projects = yield* Projects;
  const units = yield* Units;
  const project = yield* projects.create(principal, org, { name: `${name}-project` });
  const unit = yield* units.create(principal, project.id, { name, kind: "app" });
  const port = yield* units.addPort(principal, unit.id, {
    containerPort: 8080,
    protocol: "tcp",
    http: true,
  });
  return { unit, port };
});

/** Claims `hostname` on the unit's port and points its DNS here, so the gateway serves it. */
const served = Effect.fn("GatewayTest.served")(function* (
  scene: Scene,
  target: {
    readonly unit: { readonly id: Ids.UnitId };
    readonly port: { readonly id: Ids.PortId };
  },
  hostname: string,
) {
  const domains = yield* Domains;
  const { domain: claimed } = yield* domains.claim(scene.admin, target.unit.id, {
    portId: target.port.id,
    hostname,
  });
  TestCatalog.pointHere(scene, claimed);
  const state = yield* domains.checkDns(claimed.id);
  assert.strictEqual(state, "active");
  return TestCatalog.asHttp(claimed);
});

/** A wildcard issued by DNS-01 through a Cloudflare integration, active and served. */
const servedByDns01 = Effect.fn("GatewayTest.servedByDns01")(function* (scene: Scene) {
  const integrations = yield* Integrations;
  const domains = yield* Domains;
  const integration = yield* integrations.create(scene.admin, scene.org, {
    name: "Cloudflare",
    kind: "cloudflare",
    address: "example.com",
    credential: Redacted.make(TOKEN),
  });
  const target = yield* httpUnit(scene.admin, scene.org);
  const { domain: claimed } = yield* domains.claim(scene.admin, target.unit.id, {
    portId: target.port.id,
    hostname: "*.example.com",
    dnsIntegrationId: integration.id,
  });
  TestCatalog.pointHere(scene, claimed);
  const state = yield* domains.checkDns(claimed.id);
  assert.strictEqual(state, "active");
  return integration;
});

/** Takes loads in order until one Caddy was sent satisfies `found`: woken work, not polling. */
const attemptUntil = (
  found: (config: string) => boolean,
): Effect.Effect<string, never, FakeCaddy.FakeCaddyControl> =>
  Effect.flatMap(FakeCaddy.FakeCaddyControl, (control) =>
    Effect.flatMap(control.nextAttempt, (attempt) =>
      found(attempt.config) ? Effect.succeed(attempt.config) : attemptUntil(found),
    ),
  );

const gatewayRevision = Effect.map(select`SELECT gateway_revision FROM installation`, (rows) =>
  Number(rows[0]?.[0]),
);

const writeRows = Effect.fn("GatewayTest.writeRows")(function* (
  statement: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>,
) {
  const commits = yield* CommitCoordinator;
  yield* commits.commit(Effect.as(statement, { result: undefined }));
});

const lastApplied = Effect.flatMap(FakeCaddy.FakeCaddyControl, (control) =>
  Effect.map(control.applied, (all) => all.at(-1)),
);

/** The panel's DNS integration and origin lock as the node holds them. */
const panelSettings = Effect.map(
  select`
    SELECT json_extract(settings_json, '$.gateway.panelDnsIntegrationId'),
      json_extract(settings_json, '$.gateway.panelOriginLock')
    FROM installation
  `,
  (rows) => rows[0],
);

/** The routes of the last config Caddy took. */
const lastRoutes = Effect.map(lastApplied, routesOf);

layer(TestStore.platform, { buildPerTest: true })("catalog gateway", (it) => {
  describe("catalog/Integrations", () => {
    it.effect(
      "seals the token write-only into the organisation's scope and never reads it back",
      () =>
        onGateway(({ admin, org }) =>
          Effect.gen(function* () {
            const integrations = yield* Integrations;
            const secrets = yield* Secrets;
            const live = yield* (yield* EventBus).subscribe({});
            const created = yield* integrations.create(admin, org, {
              name: "Cloudflare",
              kind: "cloudflare",
              address: "Example.COM.",
              credential: Redacted.make(TOKEN),
            });
            assert.deepInclude(created, {
              address: "example.com",
              hasCredential: true,
              revision: 1,
            });
            const signals = yield* Queue.takeAll(live);
            const announced = Arr.filterMap(signals, (signal) =>
              signal._tag === "event" && signal.event.resourceId === created.id
                ? Result.succeed([signal.event.type, signal.event.data])
                : Result.failVoid,
            );
            assert.deepStrictEqual(announced, [["resource.changed", { kind: "integration" }]]);
            const listed = yield* integrations.list(admin, org);
            assert.notInclude(GatewayConfig.canonical(listed.value), TOKEN);
            assert.notInclude(GatewayConfig.canonical(listed.value), "scv_");
            const [sealed] = yield* select`
              SELECT i.credential_secret_version_id, s.scope, s.key_name FROM integration i
              JOIN secret_version s ON s.id = i.credential_secret_version_id
            `;
            const [first, scope, keyName] = sealed ?? [];
            assert.match(String(first), /^scv_/u);
            assert.deepStrictEqual([scope, keyName], [`org:${org}`, `integration:${created.id}`]);
            const version = yield* decodeVersion(first);
            const opened = yield* secrets.decryptVersion(version);
            assert.strictEqual(Redacted.value(opened), TOKEN);

            const rotated = yield* integrations.update(admin, org, created.id, {
              revision: 1,
              credential: Redacted.make(`${TOKEN}-2`),
            });
            assert.strictEqual(rotated.revision, 2);
            const [resealed] = yield* select`SELECT credential_secret_version_id FROM integration`;
            const second = resealed?.[0];
            assert.notStrictEqual(second, first, "a new token is a new immutable version");
            const stale = yield* refusal(
              integrations.update(admin, org, created.id, { revision: 1, name: "again" }),
            );
            assert.strictEqual(stale, "Conflict");
            const blank = yield* refusal(
              integrations.create(admin, org, {
                name: "Blank",
                kind: "cloudflare",
                address: "example.org",
                credential: Redacted.make(" "),
              }),
            );
            assert.strictEqual(blank, "Invalid");
          }),
        ),
    );

    it.effect("sends a git token to one https host and path, and nowhere else", () =>
      onGateway(({ admin, org }) =>
        Effect.gen(function* () {
          const integrations = yield* Integrations;
          const git = (name: string, address: string) =>
            integrations.create(admin, org, {
              name,
              kind: "git",
              address,
              credential: Redacted.make("x-access-token:ghp_0123456789"),
            });
          const created = yield* git("GitHub", " https://GitHub.com:443/acme/ ");
          assert.deepInclude(created, { kind: "git", address: "https://github.com/acme" });
          const moved = yield* integrations.update(admin, org, created.id, {
            revision: 1,
            address: "https://git.example.com:8443/team/",
          });
          assert.strictEqual(moved.address, "https://git.example.com:8443/team");
          const refused = yield* Effect.forEach(
            [
              "http://github.com/acme",
              "https://bot:secret@github.com/acme",
              "https://github.com/acme?ref=main",
              "https://github.com/acme#main",
              "https://10.0.0.1/acme",
              "https://*.github.com",
              "https://github.com/acme/tools/..",
              "github.com/acme",
            ],
            (address, index) => refusal(git(`refused-${index}`, address)),
            { concurrency: 1 },
          );
          assert.deepStrictEqual(
            refused,
            Arr.map(refused, () => "Invalid"),
          );
        }),
      ),
    );

    it.effect("takes an s3 origin, a readable access key id and a write-only secret", () =>
      onGateway(({ admin, org }) =>
        Effect.gen(function* () {
          const integrations = yield* Integrations;
          const s3 = (name: string, fields: { address?: string; accessKeyId?: string } = {}) =>
            integrations.create(admin, org, {
              name,
              kind: "s3",
              address: fields.address ?? "http://127.0.0.1:9000",
              ...(fields.accessKeyId === undefined ? {} : { accessKeyId: fields.accessKeyId }),
              credential: Redacted.make("secret-key-123"),
            });
          const created = yield* s3("MinIO", {
            address: " http://127.0.0.1:9000/ ",
            accessKeyId: " minioadmin ",
          });
          assert.deepInclude(created, {
            kind: "s3",
            address: "http://127.0.0.1:9000",
            accessKeyId: "minioadmin",
            hasCredential: true,
          });
          const listed = yield* integrations.list(admin, org);
          assert.strictEqual(listed.value.length, 1);
          assert.notInclude(GatewayConfig.canonical(listed.value), "secret-key-123");
          const moved = yield* integrations.update(admin, org, created.id, {
            revision: 1,
            address: "https://S3.Example.COM:443/",
          });
          assert.deepInclude(moved, {
            address: "https://s3.example.com",
            accessKeyId: "minioadmin",
          });
          const rotated = yield* integrations.update(admin, org, created.id, {
            revision: 2,
            accessKeyId: "ak2",
            credential: Redacted.make("sk2"),
          });
          assert.deepInclude(rotated, { address: "https://s3.example.com", accessKeyId: "ak2" });
          const badAddresses = yield* Effect.forEach(
            [
              "ftp://127.0.0.1:9000",
              "http://user:pass@127.0.0.1:9000",
              "https://s3.example.com/backups",
              "https://s3.example.com/backups/",
              "https://s3.example.com?foo=bar",
              "https://s3.example.com#frag",
              "not-a-url",
            ],
            (address, index) => refusal(s3(`bad-addr-${index}`, { address, accessKeyId: "ak" })),
            { concurrency: 1 },
          );
          assert.deepStrictEqual(
            badAddresses,
            Arr.map(badAddresses, () => "Invalid"),
          );
          const badKeys = yield* Effect.forEach(
            [undefined, "", " ", "has space", "k".repeat(129)],
            (accessKeyId, index) =>
              refusal(s3(`bad-key-${index}`, accessKeyId === undefined ? {} : { accessKeyId })),
            { concurrency: 1 },
          );
          assert.deepStrictEqual(
            badKeys,
            Arr.map(badKeys, () => "Invalid"),
          );
          const secretWithSpace = yield* refusal(
            integrations.create(admin, org, {
              name: "spaced",
              kind: "s3",
              address: "http://127.0.0.1:9000",
              accessKeyId: "ak",
              credential: Redacted.make("two words"),
            }),
          );
          const keyOnCloudflare = yield* refusal(
            integrations.create(admin, org, {
              name: "Cloudflare",
              kind: "cloudflare",
              address: "example.com",
              accessKeyId: "ak",
              credential: Redacted.make(TOKEN),
            }),
          );
          assert.deepStrictEqual([secretWithSpace, keyOnCloudflare], ["Invalid", "Invalid"]);
          const cloudflare = yield* integrations.create(admin, org, {
            name: "Cloudflare",
            kind: "cloudflare",
            address: "example.com",
            credential: Redacted.make(TOKEN),
          });
          assert.isNull(cloudflare.accessKeyId);
          const keyAdded = yield* refusal(
            integrations.update(admin, org, cloudflare.id, { revision: 1, accessKeyId: "ak" }),
          );
          assert.strictEqual(keyAdded, "Invalid");
        }),
      ),
    );

    it.effect("keeps one organisation's integrations out of another's reach", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const { admin, org } = scene;
          const integrations = yield* Integrations;
          const organisations = yield* Organisations;
          const domains = yield* Domains;
          const mine = yield* integrations.create(admin, org, {
            name: "Cloudflare",
            kind: "cloudflare",
            address: "example.com",
            credential: Redacted.make(TOKEN),
          });
          const friends = yield* organisations.create(admin, {
            name: "friends",
            budget: TestAccess.BUDGET,
          });
          const bob = yield* join(admin, "bob", Access.orgScope(friends.id), Access.OWNER_ROLE_ID);
          const theirs = yield* httpUnit(bob.principal, friends.id, "theirs");

          const refused = yield* refusal(integrations.list(bob.principal, org));
          assert.include(["NotFound", "Forbidden"], refused);
          const reached = yield* refusal(
            integrations.update(bob.principal, friends.id, mine.id, { revision: 1, name: "x" }),
          );
          assert.strictEqual(reached, "NotFound");
          const borrowed = yield* refusal(
            domains.claim(bob.principal, theirs.unit.id, {
              portId: theirs.port.id,
              hostname: "*.example.com",
              dnsIntegrationId: mine.id,
            }),
          );
          assert.strictEqual(borrowed, "NotFound", "another organisation's token is no one's");
          const listed = yield* integrations.list(bob.principal, friends.id);
          assert.deepStrictEqual(listed.value, []);

          const ours = yield* httpUnit(admin, org);
          yield* domains.claim(admin, ours.unit.id, {
            portId: ours.port.id,
            hostname: "*.example.com",
            dnsIntegrationId: mine.id,
          });
          const refused2 = yield* refusal(integrations.delete(admin, org, mine.id));
          assert.strictEqual(refused2, "Conflict");
          const refused3 = yield* refusal(
            integrations.update(admin, org, mine.id, { revision: 1, address: "example.org" }),
          );
          assert.strictEqual(refused3, "Invalid", "a zone change may not strand a domain using it");
        }),
      ),
    );
  });

  describe("catalog/Domains", () => {
    it.effect("claims on an HTTP port, bumping the gateway revision in the same commit", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const target = yield* httpUnit(scene.admin, scene.org);
          const before = yield* gatewayRevision;
          const first = yield* domains.claim(scene.admin, target.unit.id, {
            portId: target.port.id,
            hostname: " Play.Example.COM. ",
          });
          assert.deepInclude(first.domain, {
            hostname: "play.example.com",
            acmeState: "waiting_for_dns",
            unitId: target.unit.id,
          });
          assert.deepStrictEqual(first.primary, {
            before: null,
            after: "play.example.com",
            changed: true,
          });
          const revision = yield* gatewayRevision;
          assert.strictEqual(revision, before + 1);

          const second = yield* domains.claim(scene.admin, target.unit.id, {
            portId: target.port.id,
            hostname: "www.example.com",
          });
          assert.isFalse(second.primary.changed, "a second domain leaves ALLOCO_DOMAIN alone");
          const listed = yield* domains.list(scene.admin, target.unit.id);
          assert.deepStrictEqual(
            Arr.map(listed.value, (one) => one.hostname),
            ["play.example.com", "www.example.com"],
          );
          const released = yield* domains.release(scene.admin, target.unit.id, first.domain.id);
          assert.deepStrictEqual(released, {
            before: "play.example.com",
            after: "www.example.com",
            changed: true,
          });
          const revision2 = yield* gatewayRevision;
          assert.strictEqual(revision2, before + 3);
        }),
      ),
    );

    it.effect("refuses malformed, IP, bare wildcard, non-HTTP, taken and reserved names", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const units = yield* Units;
          const target = yield* httpUnit(scene.admin, scene.org);
          const game = yield* units.addPort(scene.admin, target.unit.id, {
            containerPort: 25565,
            protocol: "tcp",
          });
          yield* domains.setPanelHostname(scene.admin, { hostname: "panel.example.com" });
          yield* domains.claim(scene.admin, target.unit.id, {
            portId: target.port.id,
            hostname: "taken.example.com",
          });
          const claim = (hostname: string, portId: Ids.PortId = target.port.id) =>
            refusal(domains.claim(scene.admin, target.unit.id, { portId, hostname }));
          const refusals = yield* Effect.all(
            [
              claim("localhost"),
              claim("bad_label.example.com"),
              claim("-dash.example.com"),
              claim("203.0.113.7"),
              claim("[2001:db8::1]"),
              claim("*.example.com"),
              claim("a.*.example.com"),
              claim("café.example.com"),
              claim("example.123"),
              claim("ok.example.com", game.id),
              claim("TAKEN.example.com"),
              claim("panel.example.com"),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(refusals, [
            ...Arr.replicate("Invalid", 10),
            "Conflict",
            "Invalid",
          ]);
        }),
      ),
    );

    it.effect("keeps the panel off a verified claim's name, and drops an unverified squatter", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const proved = yield* httpUnit(scene.admin, scene.org, "proved");
          yield* served(scene, proved, "taken.example.com");
          const refused = yield* refusal(
            domains.setPanelHostname(scene.admin, { hostname: "taken.example.com" }),
          );
          assert.strictEqual(refused, "Conflict");

          const squatter = yield* httpUnit(scene.admin, scene.org, "squatter");
          const { domain: squatted } = yield* domains.claim(scene.admin, squatter.unit.id, {
            portId: squatter.port.id,
            hostname: "panel.example.com",
          });
          assert.isNull(TestCatalog.asHttp(squatted).verification.verifiedAt);
          const live = yield* (yield* EventBus).subscribe({});
          yield* domains.setPanelHostname(scene.admin, { hostname: "panel.example.com" });
          const panel = yield* domains.panelHostname;
          assert.strictEqual(panel, "panel.example.com");
          const left = yield* domains.list(scene.admin, squatter.unit.id);
          assert.deepStrictEqual(left.value, []);
          const signals = yield* Queue.takeAll(live);
          const announced = Arr.filterMap(signals, (signal) =>
            signal._tag === "event" && signal.event.resourceId === squatted.id
              ? Result.succeed(signal.event.type)
              : Result.failVoid,
          );
          assert.deepStrictEqual(announced, ["resource.deleted"]);
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("issues the panel's certificate through a Cloudflare zone, behind its edge", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integrations = yield* Integrations;
          const integration = yield* integrations.create(scene.admin, scene.org, {
            name: "Cloudflare",
            kind: "cloudflare",
            address: "example.com",
            credential: Redacted.make(TOKEN),
          });
          const outside = yield* refusal(
            domains.setPanelHostname(scene.admin, {
              hostname: "panel.example.org",
              dnsIntegrationId: integration.id,
            }),
          );
          assert.strictEqual(outside, "Invalid");

          yield* domains.setPanelHostname(scene.admin, {
            hostname: "panel.example.com",
            dnsIntegrationId: integration.id,
            originLock: true,
          });
          const issuing = yield* attemptUntil(Str.includes(`"api_token":"${TOKEN}"`));
          const locked = yield* decodeConfig(issuing);
          assert.deepStrictEqual(at(locked, "apps", "tls", "automation", "policies"), [
            {
              subjects: ["panel.example.com"],
              issuers: [
                {
                  module: "acme",
                  challenges: { dns: { provider: { name: "cloudflare", api_token: TOKEN } } },
                },
              ],
            },
          ]);
          const [, lock, panel] = routesOf(locked);
          assert.deepStrictEqual(at(lock, "handle"), [
            { handler: "static_response", status_code: 403, close: true },
          ]);
          assert.deepStrictEqual(hostsOf(lock), ["panel.example.com"]);
          assert.deepStrictEqual(hostsOf(panel), ["panel.example.com"]);

          // The panel's certificate needs the integration: it stays, zone and all.
          const inUse = yield* refusal(integrations.delete(scene.admin, scene.org, integration.id));
          const moved = yield* refusal(
            integrations.update(scene.admin, scene.org, integration.id, {
              revision: integration.revision,
              address: "example.org",
            }),
          );
          assert.deepStrictEqual([inUse, moved], ["Conflict", "Invalid"]);

          // A new token is a new config, even with no tenant domain on the integration.
          const before = yield* gatewayRevision;
          yield* integrations.update(scene.admin, scene.org, integration.id, {
            revision: integration.revision,
            credential: Redacted.make(`${TOKEN}-rotated`),
          });
          const rotated = yield* gatewayRevision;
          assert.strictEqual(rotated, before + 1);
          yield* attemptUntil(Str.includes(`"api_token":"${TOKEN}-rotated"`));

          // Left out, both stay; asked off, both go, and the integration is free again.
          yield* domains.setPanelHostname(scene.admin, { hostname: "panel.example.com" });
          const kept = yield* panelSettings;
          assert.deepStrictEqual(kept, [integration.id, 1]);
          yield* domains.setPanelHostname(scene.admin, {
            hostname: "panel.example.com",
            dnsIntegrationId: null,
            originLock: false,
          });
          const unlocked = yield* attemptUntil((config) => !config.includes(TOKEN));
          const open = yield* decodeConfig(unlocked);
          assert.isUndefined(at(open, "apps", "tls"));
          assert.deepStrictEqual(Arr.map(routesOf(open), hostsOf), [
            undefined,
            ["panel.example.com"],
          ]);
          yield* integrations.delete(scene.admin, scene.org, integration.id);

          const again = yield* integrations.create(scene.admin, scene.org, {
            name: "Cloudflare",
            kind: "cloudflare",
            address: "example.com",
            credential: Redacted.make(TOKEN),
          });
          yield* domains.setPanelHostname(scene.admin, {
            hostname: "panel.example.com",
            dnsIntegrationId: again.id,
            originLock: true,
          });
          yield* domains.setPanelHostname(scene.admin, { hostname: null });
          const cleared = yield* panelSettings;
          assert.deepStrictEqual(cleared, [null, 0]);
        }),
      ),
    );

    it.effect("refuses a name whose verification record would be too long to look up", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const target = yield* httpUnit(scene.admin, scene.org);
          const named = (last: number) =>
            `${Arr.join(Arr.replicate("a".repeat(63), 3), ".")}.${"b".repeat(last)}.com`;
          const claim = (hostname: string) =>
            domains.claim(scene.admin, target.unit.id, { portId: target.port.id, hostname });
          // A name of 250 characters, but `_alloco-verify.` makes its TXT record's 265.
          assert.lengthOf(named(54), 250);
          const tooLong = yield* refusal(claim(named(54)));
          assert.strictEqual(tooLong, "Invalid");
          // 238 characters: the TXT record's name is exactly 253.
          const { domain } = yield* claim(named(42));
          assert.lengthOf(TestCatalog.asHttp(domain).verification.name, 253);
        }),
      ),
    );

    it.effect("reserves the hostnames ALLOCO_ORIGINS serves the panel at", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integrations = yield* Integrations;
          const target = yield* httpUnit(scene.admin, scene.org);
          const integration = yield* integrations.create(scene.admin, scene.org, {
            name: "Cloudflare",
            kind: "cloudflare",
            address: "example.net",
            credential: Redacted.make(TOKEN),
          });
          const claim = (hostname: string) =>
            refusal(
              domains.claim(scene.admin, target.unit.id, {
                portId: target.port.id,
                hostname,
                dnsIntegrationId: integration.id,
              }),
            );
          const refusals = yield* Effect.all(
            [claim("Console.Example.NET."), claim("*.example.net")],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(refusals, ["Invalid", "Invalid"]);
          // A sibling of the reserved name, and a wildcard a level below it, are anyone's.
          yield* domains.claim(scene.admin, target.unit.id, {
            portId: target.port.id,
            hostname: "shop.example.net",
          });
          yield* domains.claim(scene.admin, target.unit.id, {
            portId: target.port.id,
            hostname: "*.console.example.net",
            dnsIntegrationId: integration.id,
          });
        }),
      ),
    );

    it.effect("lets a wildcard cover one label, through an integration of its own zone", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integrations = yield* Integrations;
          const target = yield* httpUnit(scene.admin, scene.org);
          const integration = yield* integrations.create(scene.admin, scene.org, {
            name: "Cloudflare",
            kind: "cloudflare",
            address: "example.org",
            credential: Redacted.make(TOKEN),
          });
          yield* domains.setPanelHostname(scene.admin, { hostname: "deep.panel.example.org" });
          const claim = (hostname: string) =>
            Effect.result(
              domains.claim(scene.admin, target.unit.id, {
                portId: target.port.id,
                hostname,
                dnsIntegrationId: integration.id,
              }),
            );
          const outcomes = yield* Effect.forEach(
            ["*.panel.example.org", "*.example.org", "*.example.com"],
            (hostname) =>
              Effect.map(claim(hostname), (result) =>
                result._tag === "Success" ? "claimed" : result.failure._tag,
              ),
            { concurrency: 1 },
          );
          assert.deepStrictEqual(outcomes, ["Invalid", "claimed", "Invalid"]);
        }),
      ),
    );

    it.effect("keeps a wildcard's zone to its own project", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integrations = yield* Integrations;
          const integration = yield* integrations.create(scene.admin, scene.org, {
            name: "Cloudflare",
            kind: "cloudflare",
            address: "example.com",
            credential: Redacted.make(TOKEN),
          });
          const owner = yield* httpUnit(scene.admin, scene.org, "owner");
          const other = yield* httpUnit(scene.admin, scene.org, "other");
          const claimOn = (
            target: typeof owner,
            hostname: string,
            dns01 = Str.startsWith("*.")(hostname),
          ) =>
            domains.claim(scene.admin, target.unit.id, {
              portId: target.port.id,
              hostname,
              ...(dns01 ? { dnsIntegrationId: integration.id } : {}),
            });
          /** Only a verified claim holds its zone against other projects. */
          const proveOn = Effect.fn("GatewayTest.proveOn")(function* (
            target: typeof owner,
            hostname: string,
          ) {
            const { domain } = yield* claimOn(target, hostname);
            TestCatalog.pointHere(scene, domain);
            const state = yield* domains.checkDns(domain.id);
            assert.strictEqual(state, "active");
          });

          yield* proveOn(owner, "*.a.example.com");
          // Its own project may name anything in the zone, its apex and deeper names included.
          yield* claimOn(owner, "api.a.example.com");
          yield* claimOn(owner, "a.example.com");
          yield* claimOn(owner, "deep.api.a.example.com");
          yield* claimOn(owner, "*.b.a.example.com");

          const taken = yield* Effect.all(
            [
              refusal(claimOn(other, "shop.a.example.com")),
              refusal(claimOn(other, "login.a.example.com", true)),
              refusal(claimOn(other, "x.y.a.example.com")),
              refusal(claimOn(other, "*.c.a.example.com")),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(taken, Arr.replicate("Conflict", 4));

          // Symmetrically, no wildcard may cover a name another project already holds.
          yield* proveOn(other, "sub.c.example.com");
          yield* proveOn(other, "d.example.com");
          const covering = yield* Effect.all(
            [
              refusal(claimOn(owner, "*.c.example.com")),
              refusal(claimOn(owner, "*.d.example.com")),
              refusal(claimOn(owner, "*.example.com")),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(covering, Arr.replicate("Conflict", 3));

          // A sibling zone stays open to the other project.
          yield* claimOn(other, "shop.e.example.com");
          const listed = yield* domains.list(scene.admin, other.unit.id);
          assert.deepStrictEqual(
            Arr.map(listed.value, (one) => one.hostname),
            ["sub.c.example.com", "d.example.com", "shop.e.example.com"],
          );
        }),
      ),
    );

    it.effect(
      "keeps an active route whose DNS moved away, warns since when, and clears once back",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const caddySync = yield* CaddySync;
            const target = yield* httpUnit(scene.admin, scene.org);
            const claim = yield* served(scene, target, "moving.example.com");
            yield* caddySync.reconcileNow;
            const listed = Effect.map(domains.list(scene.admin, target.unit.id), ({ value }) =>
              value[0] === undefined ? undefined : TestCatalog.asHttp(value[0]),
            );
            const routedHosts = Effect.map(lastRoutes, Arr.map(hostsOf));

            scene.records.set(claim.hostname, ["192.0.2.111"]);
            scene.txt.delete(claim.verification.name);
            const movedAt = yield* Clock.currentTimeMillis;
            const warned2 = yield* domains.checkServed;
            assert.strictEqual(warned2, 1);
            yield* TestClock.adjust("1 minute");
            // The proof is published again, the address still elsewhere: the warning keeps its start.
            TestCatalog.pointHere(scene, claim);
            scene.records.set(claim.hostname, ["192.0.2.111"]);
            yield* domains.checkServed;
            const warned = yield* listed;
            assert.deepStrictEqual(
              { state: warned?.acmeState, warning: warned?.dnsWarning },
              {
                state: "active",
                warning: {
                  since: DateTime.makeUnsafe(movedAt),
                  detail: "DNS no longer points at this node.",
                },
              },
            );
            const kept = yield* caddySync.reconcileNow;
            assert.strictEqual(stateOf(kept), "synced");
            const routes5 = yield* routedHosts;
            assert.deepStrictEqual(routes5, [undefined, ["moving.example.com"]]);

            // Back: the periodic check alone clears it.
            TestCatalog.pointHere(scene, claim);
            yield* TestClock.adjust("15 minutes");
            const cleared = yield* Effect.yieldNow.pipe(
              Effect.andThen(listed),
              Effect.repeat({ times: 100, until: (domain) => domain?.dnsWarning === null }),
            );
            assert.isNull(cleared?.dnsWarning);
            const routes4 = yield* routedHosts;
            assert.deepStrictEqual(routes4, [undefined, ["moving.example.com"]]);
          }),
        ),
    );

    it.effect(
      "reports a certificate only once the gateway serves one, and a failing one alone",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const caddySync = yield* CaddySync;
            const certificates = yield* GatewayCertificates;
            const control = yield* FakeCaddy.FakeCaddyControl;
            const one = yield* httpUnit(scene.admin, scene.org, "one");
            const two = yield* httpUnit(scene.admin, scene.org, "two");
            yield* served(scene, one, "ok.example.com");
            yield* served(scene, two, "bad.example.com");
            yield* domains.setPanelHostname(scene.admin, { hostname: "panel.example.org" });
            yield* caddySync.reconcileNow;
            yield* certificates.checkNow;
            const certificateOf = (target: typeof one) =>
              Effect.map(domains.list(scene.admin, target.unit.id), ({ value }) =>
                value[0] === undefined ? undefined : TestCatalog.asHttp(value[0]).certificate,
              );
            // DNS verified and the config applied: still no certificate served.
            assert.strictEqual((yield* certificateOf(one))?.state, "pending");
            assert.strictEqual((yield* certificateOf(two))?.state, "pending");

            const now = yield* Clock.currentTimeMillis;
            const notAfter = now + 90 * 24 * 3600 * 1000;
            yield* control.issue("ok.example.com", notAfter);
            yield* control.failIssuance(
              "bad.example.com",
              "acme: urn:ietf:params:acme:error:rejectedIdentifier",
            );
            yield* control.issue("panel.example.org", notAfter);
            yield* certificates.checkNow;
            const certificateOne = yield* certificateOf(one);
            assert.deepStrictEqual(certificateOne, {
              state: "active",
              reason: null,
              notAfter: DateTime.makeUnsafe(notAfter),
              issuer: "CN=Fake Caddy CA",
              checkedAt: DateTime.makeUnsafe(now),
            });
            const certificateTwo = yield* certificateOf(two);
            assert.deepInclude(certificateTwo, {
              state: "failed",
              reason: "acme: urn:ietf:params:acme:error:rejectedIdentifier",
            });
            // The failure stays its own: the gateway is synced, every route and the panel served.
            const status = yield* caddySync.reconcileNow;
            assert.strictEqual(stateOf(status), "synced");
            const routes3 = yield* lastRoutes;
            assert.deepStrictEqual(Arr.map(routes3, hostsOf).slice(1), [
              ["panel.example.org"],
              ["bad.example.com"],
              ["ok.example.com"],
            ]);
            assert.strictEqual((yield* certificates.of("panel.example.org"))?.seen.state, "active");

            // A certificate past its end is no longer active.
            yield* control.issue("ok.example.com", now + 1000);
            yield* TestClock.adjust("2 seconds");
            yield* certificates.checkNow;
            assert.strictEqual((yield* certificateOf(one))?.state, "failed");
          }),
        ),
    );

    it.effect("checks a waiting claim's DNS on retry", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const target = yield* httpUnit(scene.admin, scene.org);
          const stateOf = (id: Ids.DomainClaimId) =>
            Effect.map(domains.list(scene.admin, target.unit.id), (listed) =>
              Arr.findFirst(listed.value, (found) => found.id === id).pipe(
                Option.map((found) => TestCatalog.asHttp(found).acmeState),
                Option.getOrUndefined,
              ),
            );
          const until = (id: Ids.DomainClaimId, wanted: string) =>
            Effect.yieldNow.pipe(
              Effect.andThen(stateOf(id)),
              Effect.repeat({ until: (state) => state === wanted }),
            );
          const { domain: claimed } = yield* domains.claim(scene.admin, target.unit.id, {
            portId: target.port.id,
            hostname: "play.example.com",
          });
          assert.strictEqual(TestCatalog.asHttp(claimed).acmeState, "waiting_for_dns");
          TestCatalog.pointHere(scene, claimed);
          // Nobody calls checkDns or checkWaiting: asking again queues the check.
          yield* domains.retry(scene.admin, target.unit.id, claimed.id);
          yield* until(claimed.id, "active");
          const again = yield* domains.retry(scene.admin, target.unit.id, claimed.id);
          assert.strictEqual(
            TestCatalog.asHttp(again).acmeState,
            "active",
            "an active domain stays as it is",
          );
        }),
      ),
    );

    it.effect("activates on DNS pointing here, through a proxied Cloudflare record too", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const target = yield* httpUnit(scene.admin, scene.org);
          const { domain: claimed } = yield* domains.claim(scene.admin, target.unit.id, {
            portId: target.port.id,
            hostname: "play.example.com",
          });
          const state = yield* domains.checkDns(claimed.id);
          assert.strictEqual(state, "waiting_for_dns");
          TestCatalog.pointHere(scene, claimed);
          scene.records.set("play.example.com", [NODE_IP, "198.51.100.1"]);
          const state2 = yield* domains.checkDns(claimed.id);
          assert.strictEqual(
            state2,
            "waiting_for_dns",
            "one address elsewhere is enough to keep waiting",
          );
          yield* (yield* CaddySync).refreshCloudflare;
          scene.records.set("play.example.com", [NODE_IP, "2606:4700::6810:1"]);
          const activated = yield* domains.checkWaiting;
          assert.strictEqual(activated, 1, "a proxied Cloudflare record counts");
        }),
      ),
    );
  });

  describe("catalog/Domains verification", () => {
    it.effect("activates only once the claim's own TXT record is published", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const mine = yield* httpUnit(scene.admin, scene.org, "mine");
          const theirs = yield* httpUnit(scene.admin, scene.org, "theirs");
          const { domain: claimed } = yield* domains.claim(scene.admin, mine.unit.id, {
            portId: mine.port.id,
            hostname: "app.example.com",
          });
          const { domain: rival } = yield* domains.claim(scene.admin, theirs.unit.id, {
            portId: theirs.port.id,
            hostname: "app.example.com",
          });
          const { name, value } = TestCatalog.asHttp(claimed).verification;
          assert.strictEqual(name, "_alloco-verify.app.example.com");
          assert.match(value, /^alloco-verify=[0-9a-f]{32}$/u);
          assert.isNull(TestCatalog.asHttp(claimed).verification.verifiedAt);
          assert.notStrictEqual(TestCatalog.asHttp(rival).verification.value, value);

          scene.records.set("app.example.com", [NODE_IP]);
          const missing = yield* domains.checkDns(claimed.id);
          assert.strictEqual(missing, "waiting_for_dns", "pointing here proves nothing alone");

          scene.txt.set(name, [[TestCatalog.asHttp(rival).verification.value], ["v=spf1 -all"]]);
          const wrong = yield* domains.checkDns(claimed.id);
          assert.strictEqual(wrong, "waiting_for_dns", "another claim's token is not this one's");

          const middle = value.length / 2;
          scene.txt.set(name, [[value.slice(0, middle), value.slice(middle)]]);
          const split = yield* domains.checkDns(claimed.id);
          assert.strictEqual(split, "active", "a record's strings are joined");
          const [listed] = (yield* domains.list(scene.admin, mine.unit.id)).value;
          assert.isNotNull(
            listed === undefined ? null : TestCatalog.asHttp(listed).verification.verifiedAt,
          );
        }),
      ),
    );

    it.effect("lets the name's owner claim past a squatter, and drops the squatter's claim", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const squatter = yield* httpUnit(scene.admin, scene.org, "squatter");
          const victim = yield* httpUnit(scene.admin, scene.org, "victim");
          const hostname = "app.victim.com";
          // The victim's A record already points here: dangling, or before they claimed it.
          scene.records.set(hostname, [NODE_IP]);
          const { domain: squatted } = yield* domains.claim(scene.admin, squatter.unit.id, {
            portId: squatter.port.id,
            hostname,
          });
          const squatting = yield* domains.checkDns(squatted.id);
          assert.strictEqual(squatting, "waiting_for_dns");

          const { domain: owned } = yield* domains.claim(scene.admin, victim.unit.id, {
            portId: victim.port.id,
            hostname,
          });
          TestCatalog.pointHere(scene, owned);
          const proved = yield* domains.checkDns(owned.id);
          assert.strictEqual(proved, "active");

          const left = yield* domains.list(scene.admin, squatter.unit.id);
          assert.deepStrictEqual(left.value, []);
          const gone = yield* refusal(domains.checkDns(squatted.id));
          assert.strictEqual(gone, "NotFound");
          const again = yield* refusal(
            domains.claim(scene.admin, squatter.unit.id, { portId: squatter.port.id, hostname }),
          );
          assert.strictEqual(again, "Conflict");
          const caddySync = yield* CaddySync;
          yield* caddySync.reconcileNow;
          const routes = yield* lastRoutes;
          assert.deepInclude(Arr.map(routes, hostsOf), [hostname]);
        }),
      ),
    );

    it.effect("verifies a wildcard at its zone, then holds the zone against other projects", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integrations = yield* Integrations;
          const integration = yield* integrations.create(scene.admin, scene.org, {
            name: "Cloudflare",
            kind: "cloudflare",
            address: "example.com",
            credential: Redacted.make(TOKEN),
          });
          const owner = yield* httpUnit(scene.admin, scene.org, "owner");
          const other = yield* httpUnit(scene.admin, scene.org, "other");
          const { domain: pending } = yield* domains.claim(scene.admin, other.unit.id, {
            portId: other.port.id,
            hostname: "shop.example.com",
          });
          const { domain: wildcard } = yield* domains.claim(scene.admin, owner.unit.id, {
            portId: owner.port.id,
            hostname: "*.example.com",
            dnsIntegrationId: integration.id,
          });
          assert.strictEqual(
            TestCatalog.asHttp(wildcard).verification.name,
            "_alloco-verify.example.com",
          );
          const unpointed = yield* domains.checkDns(wildcard.id);
          assert.strictEqual(unpointed, "waiting_for_dns");
          scene.records.set("alloco-dns-check.example.com", [NODE_IP]);
          const proved = yield* domains.checkDns(wildcard.id);
          assert.strictEqual(proved, "active", "the organisation's own Cloudflare zone proves it");

          const left = yield* domains.list(scene.admin, other.unit.id);
          assert.notInclude(
            Arr.map(left.value, (one) => one.id),
            pending.id,
            "the wildcard drops the unverified claim it overlaps",
          );
          const refused = yield* Effect.all(
            [
              refusal(
                domains.claim(scene.admin, other.unit.id, {
                  portId: other.port.id,
                  hostname: "shop.example.com",
                }),
              ),
              refusal(
                domains.claim(scene.admin, other.unit.id, {
                  portId: other.port.id,
                  hostname: "example.com",
                }),
              ),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(refused, ["Conflict", "Conflict"]);
        }),
      ),
    );
  });

  describe("gateway/CaddySync", () => {
    it.effect(
      "pushes once at boot, then only on change, to each unit's static bridge address",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const caddySync = yield* CaddySync;
            const control = yield* FakeCaddy.FakeCaddyControl;
            const target = yield* httpUnit(scene.admin, scene.org);
            yield* served(scene, target, "play.example.com");
            const status = yield* caddySync.reconcileNow;
            const revision = yield* gatewayRevision;
            assert.strictEqual(status.appliedRevision, revision);
            assert.strictEqual(status.desiredRevision, status.appliedRevision);
            assert.isNull(status.lastError);
            const route = (yield* lastRoutes).at(-1);
            assert.deepStrictEqual(hostsOf(route), ["play.example.com"]);
            assert.deepStrictEqual(at(route, "handle", 0, "upstreams"), [
              { dial: `${target.unit.bridgeIp}:8080` },
            ]);

            const loads = yield* control.attempts;
            const reads = yield* control.reads;
            yield* caddySync.reconcileNow;
            yield* caddySync.resync;
            assert.deepStrictEqual(
              { attempts: yield* control.attempts, reads: yield* control.reads },
              { attempts: loads, reads: reads + 2 },
              "each pass reads Caddy back; one that runs the state is not reloaded",
            );
          }),
        ),
    );

    it.effect(
      "counts a load whose reply was lost by what Caddy runs, and pushes a later removal",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const hostname = "uncertain.example.com";
            const caddySync = yield* CaddySync;
            const domains = yield* Domains;
            const control = yield* FakeCaddy.FakeCaddyControl;
            yield* control.loseReplyWhen((config) =>
              routesOf(config).some(
                (route) => GatewayConfig.canonical(hostsOf(route)) === `["${hostname}"]`,
              )
                ? "the reply was lost"
                : undefined,
            );
            const target = yield* httpUnit(scene.admin, scene.org);
            const claim = yield* served(scene, target, hostname);
            const loaded = yield* caddySync.reconcileNow;
            assert.strictEqual(stateOf(loaded), "synced", "Caddy runs it, whatever its reply was");
            assert.deepStrictEqual((yield* lastRoutes).map(hostsOf), [undefined, [hostname]]);

            yield* domains.release(scene.admin, target.unit.id, claim.id);
            const reverted = yield* caddySync.reconcileNow;
            assert.deepInclude(reverted, { lastError: null });
            assert.strictEqual(reverted.appliedRevision, reverted.desiredRevision);
            assert.deepStrictEqual((yield* lastRoutes).map(hostsOf), [undefined]);
          }),
        ),
    );

    it.effect(
      "brings back what a restart, a hand edit or a hung socket took, with nobody asking",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const caddySync = yield* CaddySync;
            const control = yield* FakeCaddy.FakeCaddyControl;
            const target = yield* httpUnit(scene.admin, scene.org);
            yield* served(scene, target, "play.example.com");
            yield* caddySync.reconcileNow;
            const expected = yield* lastApplied;
            const restored = Effect.gen(function* () {
              yield* TestClock.adjust("30 seconds");
              const attempt = yield* control.nextAttempt;
              assert.strictEqual(attempt.outcome, "applied");
              const pushed3 = yield* lastApplied;
              assert.deepStrictEqual(pushed3, expected);
              const status = yield* caddySync.status;
              assert.strictEqual(stateOf(status), "synced");
              const now2 = yield* Clock.currentTimeMillis;
              assert.strictEqual(status.checkedAt, now2);
            });

            // A Caddy restarted without its autosave, its start never heard of.
            yield* control.restart;
            yield* restored;
            // Someone edits the config through the admin API.
            yield* control.tamper(GatewayConfig.canonical({ apps: {} }));
            yield* restored;
            // The admin socket stops answering: said as such, and since when.
            yield* control.setUnresponsive(true);
            const stuckAt = (yield* Clock.currentTimeMillis) + 60_000;
            yield* TestClock.adjust("60 seconds");
            const stuck = yield* caddySync.status;
            assert.strictEqual(stateOf(stuck), "unreachable");
            assert.strictEqual(stuck.unreachableSince, stuckAt);
            assert.include(stuck.lastError?.detail ?? "", "no answer in 30s");
            // Restarted (as `CaddyContainer` does), it answers again and gets its config back.
            yield* control.restart;
            yield* TestClock.adjust("30 seconds");
            const back = yield* caddySync.reconcileNow;
            assert.strictEqual(stateOf(back), "synced");
            assert.isNull(back.unreachableSince);
            const pushed2 = yield* lastApplied;
            assert.deepStrictEqual(pushed2, expected);
          }),
        ),
    );

    const OVERLAY = {
      apps: {
        crowdsec: { api_url: "http://127.0.0.1:8080", api_key: "bouncer-key-0123456789" },
        http: { grace_period: "5s" },
      },
      handlers: [{ handler: "appsec" }],
    };
    // oxlint-disable-next-line effecttsgo/global-json -- a literal of plain data: stringify cannot throw on it.
    const OVERLAY_FILE = JSON.stringify(OVERLAY);
    const hasOverlay = (config: unknown) => at(config, "apps", "crowdsec") !== undefined;
    /** What a gateway restarted with `--resume` comes back running. */
    const resumed = Effect.gen(function* () {
      yield* (yield* FakeCaddy.FakeCaddyControl).resume;
      const running = yield* (yield* Caddy).running;
      const text = Option.getOrUndefined(Option.map(running, Redacted.value)) ?? "null";
      return yield* decodeConfig(text);
    });

    it.effect(
      "never lets Caddy autosave an overlaid config, so a restart resumes the bare one",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const caddySync = yield* CaddySync;
            const target = yield* httpUnit(scene.admin, scene.org);
            yield* served(scene, target, "play.example.com");
            scene.overlay.current = Option.some(OVERLAY_FILE);
            const applied = yield* caddySync.reconcileNow;
            assert.strictEqual(applied.overlay.state, "applied");
            const overlaid = yield* lastApplied;
            assert.strictEqual(at(overlaid, "admin", "config", "persist"), false);
            // Only on top of the bare config of the same desired state, which Caddy autosaved.
            const loads = yield* Effect.map(
              FakeCaddy.FakeCaddyControl.use((c) => c.applied),
              (all) => all.slice(-2),
            );
            assert.deepStrictEqual(Arr.map(loads, hasOverlay), [false, true]);
            const bare = yield* resumed;
            assert.isFalse(hasOverlay(bare));
            assert.isUndefined(at(bare, "admin", "config"));
            assert.deepStrictEqual(Arr.map(routesOf(bare), hostsOf), [
              undefined,
              ["play.example.com"],
            ]);
            // The node puts the overlay back on what Caddy resumed.
            const back = yield* caddySync.reconcileNow;
            assert.strictEqual(back.overlay.state, "applied");
            const reapplied = yield* lastApplied;
            assert.isTrue(hasOverlay(reapplied));
            // A change made under the overlay is autosaved too: a restart never brings back old routes.
            const second = yield* httpUnit(scene.admin, scene.org, "second");
            yield* served(scene, second, "two.example.com");
            yield* caddySync.reconcileNow;
            const moved = yield* resumed;
            assert.isFalse(hasOverlay(moved));
            assert.deepStrictEqual(Arr.map(routesOf(moved), hostsOf), [
              undefined,
              ["play.example.com"],
              ["two.example.com"],
            ]);
          }),
        ),
    );

    it.effect("puts the operator's overlay on tenant routes only, read afresh each pass", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const target = yield* httpUnit(scene.admin, scene.org);
          yield* served(scene, target, "play.example.com");
          yield* (yield* Domains).setPanelHostname(scene.admin, { hostname: "panel.example.org" });
          scene.overlay.current = Option.some(OVERLAY_FILE);
          const applied = yield* caddySync.reconcileNow;
          assert.strictEqual(stateOf(applied), "synced");
          assert.deepStrictEqual(applied.overlay, {
            state: "applied",
            detail: "1 handler before every tenant route's proxy; apps merged: crowdsec, http",
          });
          const config = yield* lastApplied;
          assert.deepStrictEqual(at(config, "apps", "crowdsec"), OVERLAY.apps.crowdsec);
          // Merged under alloco's own: its servers stay, the overlay's other keys join them.
          assert.strictEqual(at(config, "apps", "http", "grace_period"), "5s");
          const routes = routesOf(config);
          const handlersOf = (hostname: string) =>
            Arr.map(
              Arr.filter(
                listOf(
                  at(
                    routes.find((route) => hostsOf(route)?.toString() === hostname),
                    "handle",
                  ),
                ),
                Predicate.isReadonlyObject,
              ),
              (handler) => at(handler, "handler"),
            );
          assert.deepStrictEqual(handlersOf("play.example.com"), ["appsec", "reverse_proxy"]);
          assert.deepStrictEqual(handlersOf("panel.example.org"), ["reverse_proxy"]);
          // Applied, a regular pass sends Caddy nothing.
          const control = yield* FakeCaddy.FakeCaddyControl;
          const loads = yield* control.attempts;
          const again = yield* caddySync.reconcileNow;
          assert.strictEqual(again.overlay.state, "applied");
          const sent = yield* control.attempts;
          assert.strictEqual(sent, loads);

          scene.overlay.current = Option.none();
          const removed = yield* caddySync.reconcileNow;
          assert.deepStrictEqual(removed.overlay, { state: "none", detail: null });
          const bare = yield* lastApplied;
          assert.isFalse(hasOverlay(bare));
        }),
      ),
    );

    it.effect(
      "serves the bare config, saying why, when the overlay is unusable or Caddy refuses it",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const caddySync = yield* CaddySync;
            const control = yield* FakeCaddy.FakeCaddyControl;
            yield* servedByDns01(scene);
            const refusedWith = Effect.fn(function* (file: OverlayFile["current"], reason: string) {
              scene.overlay.current = file;
              const status = yield* caddySync.resync;
              assert.strictEqual(stateOf(status), "synced", reason);
              assert.strictEqual(status.overlay.state, "refused", reason);
              assert.include(status.overlay.detail ?? "", reason);
              const config = yield* lastApplied;
              assert.isFalse(hasOverlay(config), reason);
              assert.lengthOf(routesOf(config), 2, reason);
              return status.overlay.detail ?? "";
            });
            // Half-written, as when a reconcile lands mid-save.
            yield* refusedWith(Option.some('{"apps": {"crowdsec"'), "it is not valid JSON");
            yield* refusedWith(
              Option.some('{"apps": {"http": {"servers": {}}}}'),
              '"apps.http.servers" belongs to alloco',
            );
            yield* refusedWith(
              Option.some('{"handlers": [{"name": "x"}]}'),
              '"handlers" must be a list of Caddy handler objects',
            );
            yield* refusedWith(
              Option.some('{"handlers": [{"handler": "subroute", "routes": [{"@id": "waf"}]}]}'),
              '"handlers" must hold no "@id"',
            );
            yield* refusedWith(
              Option.some(" ".repeat(GatewayConfig.MAX_OVERLAY_BYTES + 1)),
              "larger than 64 KiB",
            );
            yield* refusedWith(
              {
                unreadable: "/data/gateway-overlay.json is a symlink: alloco refuses to follow it.",
              },
              "it cannot be read: /data/gateway-overlay.json is a symlink",
            );
            // Fine on its own, refused by Caddy: Caddy's reason, without the secrets it echoes.
            // One value holding another is cut whole, never leaving its tail.
            const key = OVERLAY.apps.crowdsec.api_key;
            const longer = `${key}-and-its-tail`;
            const holding = OVERLAY_FILE.replace(
              '"grace_period":"5s"',
              `"grace_period":"5s","note":"${longer}"`,
            );
            yield* control.rejectWhen((config) =>
              hasOverlay(config)
                ? `loading crowdsec app: bad token ${TOKEN}, api_key ${key}, note ${longer}, mode "5s"`
                : undefined,
            );
            const echoed = yield* refusedWith(Option.some(holding), "Caddy refused it");
            assert.notInclude(echoed, TOKEN);
            assert.notInclude(echoed, key);
            assert.notInclude(echoed, "and-its-tail");
            assert.include(echoed, 'api_key ‹redacted›, note ‹redacted›, mode "5s"');
            // A regular pass keeps it so, sending nothing again, even once Caddy would take it.
            const attempts = yield* control.attempts;
            yield* control.rejectWhen(undefined);
            const still = yield* caddySync.reconcileNow;
            assert.strictEqual(stateOf(still), "synced");
            assert.strictEqual(still.overlay.state, "refused");
            const resent = yield* control.attempts;
            assert.strictEqual(resent, attempts);
            // Fixed in the file, a regular pass takes it; removed, the next serves without it.
            scene.overlay.current = Option.some(holding.replace("5s", "6s"));
            const fixed = yield* caddySync.reconcileNow;
            assert.strictEqual(fixed.overlay.state, "applied");
            const overlaid = yield* lastApplied;
            assert.isTrue(hasOverlay(overlaid));
            scene.overlay.current = Option.none();
            const removed = yield* caddySync.reconcileNow;
            assert.deepStrictEqual(removed.overlay, { state: "none", detail: null });
            const after = yield* caddySync.reconcileNow;
            assert.strictEqual(stateOf(after), "synced");
            const unlaid = yield* lastApplied;
            assert.isFalse(hasOverlay(unlaid));
          }),
        ),
    );

    it.effect("turns an applied overlay pending while Caddy is gone or a load drops", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const target = yield* httpUnit(scene.admin, scene.org);
          yield* served(scene, target, "play.example.com");
          scene.overlay.current = Option.some(OVERLAY_FILE);
          const applied = yield* caddySync.reconcileNow;
          assert.strictEqual(applied.overlay.state, "applied");
          yield* control.setOffline(true);
          const offline = yield* caddySync.reconcileNow;
          assert.strictEqual(stateOf(offline), "unreachable");
          assert.deepStrictEqual(offline.overlay, { state: "pending", detail: null });
          yield* control.setOffline(false);
          const back = yield* caddySync.reconcileNow;
          assert.strictEqual(back.overlay.state, "applied");
          // The bare config of a change lands, the overlaid one fails on the way: not refused.
          yield* control.failWhen((config) => (hasOverlay(config) ? "upstream hiccup" : undefined));
          const two = yield* httpUnit(scene.admin, scene.org, "two");
          yield* served(scene, two, "two.example.com");
          const dropped = yield* caddySync.reconcileNow;
          assert.deepStrictEqual(dropped.overlay, { state: "pending", detail: null });
          yield* control.failWhen(undefined);
          const healed = yield* caddySync.reconcileNow;
          assert.strictEqual(healed.overlay.state, "applied");
        }),
      ),
    );

    it.effect("tries an overlay Caddy refused again every five minutes, and only that", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const target = yield* httpUnit(scene.admin, scene.org);
          yield* served(scene, target, "play.example.com");
          yield* control.rejectWhen((config) =>
            hasOverlay(config) ? "loading crowdsec app: its API is not up yet" : undefined,
          );
          scene.overlay.current = Option.some(OVERLAY_FILE);
          const refused = yield* caddySync.reconcileNow;
          assert.strictEqual(refused.overlay.state, "refused");
          const tried = yield* control.attempts;
          // The node's own passes every 30 seconds send nothing before five minutes.
          yield* TestClock.adjust("290 seconds");
          const early = yield* control.attempts;
          assert.strictEqual(early, tried);
          // Past them, it is tried once more: still refused, then not again for five minutes.
          yield* TestClock.adjust("40 seconds");
          const retried = yield* control.attempts;
          assert.strictEqual(retried, tried + 1);
          yield* caddySync.reconcileNow;
          yield* TestClock.adjust("1 minute");
          const quiet = yield* control.attempts;
          assert.strictEqual(quiet, tried + 1);
          // What the overlay needed came up: the next retry takes it, with nobody asking.
          yield* control.rejectWhen(undefined);
          yield* TestClock.adjust("5 minutes");
          const status = yield* caddySync.status;
          assert.strictEqual(status.overlay.state, "applied");
          const retaken = yield* lastApplied;
          assert.isTrue(hasOverlay(retaken));
        }),
      ),
    );

    it.effect("blames the gateway, not the overlay, when Caddy refuses the bare config too", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const target = yield* httpUnit(scene.admin, scene.org);
          yield* served(scene, target, "play.example.com");
          yield* control.rejectWhen((config) =>
            routesOf(config).length > 1 ? "loading config: unknown module" : undefined,
          );
          scene.overlay.current = Option.some(OVERLAY_FILE);
          const refused = yield* caddySync.resync;
          assert.strictEqual(stateOf(refused), "rejected");
          assert.include(refused.lastError?.detail ?? "", "unknown module");
          assert.deepStrictEqual(refused.overlay, { state: "pending", detail: null });
          // A regular pass sends nothing again and still blames nothing on the overlay.
          const attempts = yield* control.attempts;
          const still = yield* caddySync.reconcileNow;
          assert.strictEqual(stateOf(still), "rejected");
          assert.deepStrictEqual(still.overlay, { state: "pending", detail: null });
          const resent = yield* control.attempts;
          assert.strictEqual(resent, attempts);
          // A refused bare config waits for a change or a resync, however long.
          yield* TestClock.adjust("10 minutes");
          const later = yield* control.attempts;
          assert.strictEqual(later, attempts);
          // Once Caddy takes the bare config again, the overlay goes on top of it.
          yield* control.rejectWhen(undefined);
          const back = yield* caddySync.resync;
          assert.strictEqual(stateOf(back), "synced");
          assert.strictEqual(back.overlay.state, "applied");
          scene.overlay.current = Option.none();
          const removed = yield* caddySync.reconcileNow;
          assert.deepStrictEqual(removed.overlay, { state: "none", detail: null });
        }),
      ),
    );

    it.effect("sends a refused config once, keeps saying so, and again when resync asks", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          yield* control.rejectWhen((config) =>
            routesOf(config).length > 1 ? "loading config: unknown module" : undefined,
          );
          const target = yield* httpUnit(scene.admin, scene.org);
          yield* served(scene, target, "play.example.com");
          const refused = yield* caddySync.reconcileNow;
          assert.strictEqual(stateOf(refused), "rejected");
          const attempts = yield* control.attempts;
          yield* TestClock.adjust("30 seconds");
          yield* TestClock.adjust("30 seconds");
          const still = yield* caddySync.status;
          assert.strictEqual(stateOf(still), "rejected");
          const sent2 = yield* control.attempts;
          assert.strictEqual(sent2, attempts, "not sent again every pass");
          yield* control.rejectWhen(undefined);
          const resynced = yield* caddySync.resync;
          assert.strictEqual(stateOf(resynced), "synced");
          const sent = yield* control.attempts;
          assert.strictEqual(sent, attempts + 1);
        }),
      ),
    );

    it.effect("regenerates the same routes after a restart, only the proxy token new", () =>
      acrossRestart(
        (scene) =>
          Effect.gen(function* () {
            const target = yield* httpUnit(scene.admin, scene.org);
            yield* served(scene, target, "one.example.com");
            yield* served(scene, target, "two.example.com");
            yield* (yield* Domains).setPanelHostname(scene.admin, {
              hostname: "panel.example.org",
            });
            yield* (yield* CaddySync).reconcileNow;
            return yield* lastApplied;
          }),
        (_scene, before) =>
          Effect.gen(function* () {
            const after = yield* lastApplied;
            const withoutToken = (config: unknown) =>
              GatewayConfig.canonical(config).replace(/"X-Alloco-Proxy":\["[^"]+"\]/u, "");
            assert.strictEqual(withoutToken(after), withoutToken(before));
            assert.notStrictEqual(GatewayConfig.canonical(after), GatewayConfig.canonical(before));
          }),
      ),
    );

    it.effect("retries a resync that found Caddy away, with no periodic check to catch it", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const target = yield* httpUnit(scene.admin, scene.org);
          yield* served(scene, target, "play.example.com");
          yield* caddySync.reconcileNow;
          const revision = yield* gatewayRevision;
          // The loop takes every wake the commits left and goes back to waiting for the next.
          yield* TestClock.adjust("1 second");
          const settledAttempts = yield* control.attempts;
          yield* TestClock.adjust("1 second");
          const idleAttempts = yield* control.attempts;
          assert.strictEqual(idleAttempts, settledAttempts, "the loop is idle");
          // A restarted gateway whose admin socket does not answer yet when the watch resyncs.
          yield* control.restart;
          yield* control.setOffline(true);
          const failed = yield* caddySync.resync;
          assert.deepInclude(failed, { failures: 1 });
          assert.strictEqual(stateOf(failed), "unreachable");
          yield* control.setOffline(false);
          yield* TestClock.adjust("1 second");
          const back = yield* caddySync.status;
          assert.deepInclude(back, { appliedRevision: revision, failures: 0, lastError: null });
          assert.strictEqual(stateOf(back), "synced");
        }),
      ),
    );

    it.effect("coalesces wakes during an in-flight load into one trailing pass", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const domains = yield* Domains;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const target = yield* httpUnit(scene.admin, scene.org);
          const claimed = yield* Effect.forEach(
            ["a.example.com", "b.example.com", "c.example.com"],
            (hostname) =>
              Effect.map(
                domains.claim(scene.admin, target.unit.id, { portId: target.port.id, hostname }),
                (ran) => {
                  TestCatalog.pointHere(scene, ran.domain);
                  return ran.domain.id;
                },
              ),
            { concurrency: 1 },
          );
          yield* caddySync.reconcileNow;
          const loads = yield* control.attempts;
          yield* control.hold;
          const [a, b, c] = claimed;
          if (a === undefined || b === undefined || c === undefined) return;
          yield* domains.checkDns(a);
          yield* control.nextStart;
          yield* domains.checkDns(b);
          yield* domains.checkDns(c);
          const joined = yield* Effect.forkChild(
            Effect.all([caddySync.reconcileNow, caddySync.reconcileNow, caddySync.wake], {
              concurrency: "unbounded",
            }),
            { startImmediately: true },
          );
          yield* control.release;
          yield* Fiber.join(joined);
          const status = yield* caddySync.reconcileNow;
          const attempts = yield* control.attempts;
          assert.strictEqual(attempts, loads + 2, "one in flight, one trailing");
          const revision = yield* gatewayRevision;
          assert.strictEqual(status.appliedRevision, revision);
          const routes = yield* lastRoutes;
          assert.deepStrictEqual(Arr.map(routes.slice(1), hostsOf), [
            ["a.example.com"],
            ["b.example.com"],
            ["c.example.com"],
          ]);
        }),
      ),
    );

    it.effect("retries with backoff while Caddy is away, then serves the latest state", () =>
      Effect.gen(function* () {
        // The block shares one TestClock: times are counted from this test's own start.
        const start = yield* Clock.currentTimeMillis;
        const directory = yield* TestStore.dataDir;
        const dns = emptyDns();
        const desiredRevision = yield* Effect.gen(function* () {
          const world = yield* TestAccess.bootstrapped;
          const target = yield* httpUnit(world.admin, world.org);
          yield* served({ ...world, ...dns, directory }, target, "play.example.com");
          return yield* gatewayRevision;
        }).pipe(TestStore.boot(stack(directory, dns)));

        yield* Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const failed = (failures: number) =>
            Effect.yieldNow.pipe(
              Effect.andThen(caddySync.status),
              Effect.repeat({ times: 100, until: (status) => status.failures >= failures }),
            );
          const current = yield* failed(1);
          assert.deepInclude(current, { appliedRevision: null, failures: 1 });
          yield* TestClock.adjust("200 millis");
          const away = yield* failed(2);
          assert.deepInclude(away, { failures: 2, desiredRevision, unreachableSince: start });
          assert.strictEqual(away.lastError?.tag, "CaddyOffline");
          yield* control.setOffline(false);
          yield* TestClock.adjust("400 millis");
          const attempt3 = yield* control.nextAttempt;
          assert.strictEqual(attempt3.outcome, "applied");
          const back = yield* caddySync.status;
          assert.deepInclude(back, {
            appliedRevision: desiredRevision,
            failures: 0,
            lastError: null,
            lastAppliedAt: start + 600,
            unreachableSince: null,
          });
          const routes = yield* lastRoutes;
          assert.deepStrictEqual(hostsOf(routes.at(-1)), ["play.example.com"]);
        }).pipe(TestStore.boot(stack(directory, dns, { offline: true })));
      }),
    );

    it.effect("saves Cloudflare's ranges once and trusts them from the next push", () =>
      onGateway(() =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const before = yield* gatewayRevision;
          yield* caddySync.refreshCloudflare;
          const revision = yield* gatewayRevision;
          assert.strictEqual(revision, before + 1);
          yield* caddySync.refreshCloudflare;
          const revision2 = yield* gatewayRevision;
          assert.strictEqual(revision2, before + 1, "unchanged ranges bump nothing");
          yield* caddySync.reconcileNow;
          const pushed = yield* lastApplied;
          assert.deepStrictEqual(
            at(pushed, "apps", "http", "servers", "alloco", "trusted_proxies", "ranges"),
            [...TestCloudflare.V4, ...TestCloudflare.V6],
          );
        }),
      ),
    );

    it.effect("drops a route as soon as its port or unit goes, before the address is reused", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const units = yield* Units;
          const one = yield* httpUnit(scene.admin, scene.org, "one");
          const two = yield* httpUnit(scene.admin, scene.org, "two");
          yield* served(scene, one, "one.example.com");
          yield* served(scene, two, "two.example.com");
          yield* caddySync.reconcileNow;
          const routes = yield* lastRoutes;
          assert.strictEqual(routes.length, 3);
          yield* units.removePort(scene.admin, one.unit.id, one.port.id);
          yield* TestCatalog.retire(two.unit.id);
          const status = yield* caddySync.reconcileNow;
          const revision = yield* gatewayRevision;
          assert.strictEqual(status.appliedRevision, revision);
          const routes2 = yield* lastRoutes;
          assert.strictEqual(routes2.length, 1, "only the forged-header strip");
        }),
      ),
    );

    it.effect("keeps DNS tokens and the proxy token out of every Caddy failure it reports", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          yield* servedByDns01(scene);
          yield* (yield* Domains).setPanelHostname(scene.admin, { hostname: "panel.example.org" });
          yield* caddySync.reconcileNow;
          const pushed = yield* lastApplied;
          const proxyToken = proxyTokenOf(pushed);
          assert.isString(proxyToken);
          yield* control.failWhen((config) => `internal error: ${GatewayConfig.canonical(config)}`);
          // Someone emptied Caddy's config by hand: the next pass sends it all again.
          yield* control.tamper("{}");
          const status = yield* caddySync.resync;
          assert.strictEqual(status.lastError?.tag, "CaddyError");
          const reported = GatewayConfig.canonical(status);
          assert.notInclude(reported, TOKEN);
          assert.notInclude(reported, String(proxyToken));
          assert.include(status.lastError?.detail ?? "", "‹redacted›");
        }),
      ),
    );

    it.effect("pushes a rotated DNS token without anyone asking for a pass", () =>
      acrossRestart(
        (scene) => servedByDns01(scene),
        (scene, integration) =>
          Effect.gen(function* () {
            const integrations = yield* Integrations;
            const rotated = `${TOKEN}-rotated`;
            yield* integrations.update(scene.admin, scene.org, integration.id, {
              revision: integration.revision,
              credential: Redacted.make(rotated),
            });
            const pushed = yield* attemptUntil((config) => config.includes(rotated));
            assert.notInclude(pushed, `"${TOKEN}"`);
          }),
      ),
    );

    it.effect("reloads a gateway restarted without its config on resync", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const target = yield* httpUnit(scene.admin, scene.org);
          yield* served(scene, target, "play.example.com");
          yield* caddySync.reconcileNow;
          const expected = yield* lastApplied;

          // `docker restart` of Caddy without its autosave: the watch's resync pushes it all again.
          yield* control.restart;
          yield* caddySync.resync;
          const reloaded = yield* control.nextAttempt;
          assert.strictEqual(reloaded.outcome, "applied");
          const restored = yield* lastApplied;
          assert.deepStrictEqual(restored, expected);
        }),
      ),
    );

    it.effect("reloads a restarted gateway even when resync queues behind an in-flight load", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const target = yield* httpUnit(scene.admin, scene.org);
          yield* caddySync.reconcileNow;
          const beforeAttempts = yield* control.attempts;

          yield* control.hold;
          yield* served(scene, target, "race.example.com");
          const inflight = yield* Effect.forkChild(caddySync.reconcileNow);
          yield* control.nextStart;

          // Caddy restarts while the previous load is still completing; resync queues on the lock.
          yield* control.restart;
          const queuedResync = yield* Effect.forkChild(caddySync.resync);
          yield* Effect.yieldNow;
          yield* control.release;
          yield* Fiber.join(inflight);
          yield* Fiber.join(queuedResync);

          const afterAttempts = yield* control.attempts;
          assert.strictEqual(afterAttempts, beforeAttempts + 2);
          const applied = yield* control.applied;
          assert.isAbove(applied.length, 0);
        }),
      ),
    );
  });

  describe("gateway routing", () => {
    /** The routes of `hostname` in the last config Caddy took: its origin lock first, if any. */
    const routesFor = (hostname: string) =>
      Effect.map(lastRoutes, (routes) =>
        routes.filter((route) => listOf(hostsOf(route)).includes(hostname)),
      );
    const servedRoute = (hostname: string) =>
      Effect.map(routesFor(hostname), (routes) => routes.at(-1));

    it.effect(
      "reloads Caddy with a redirect and a routed domain, origin lock kept, and drops a route with its port",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const caddySync = yield* CaddySync;
            const domains = yield* Domains;
            const units = yield* Units;
            const web = yield* httpUnit(scene.admin, scene.org, "web");
            const api = yield* httpUnit(scene.admin, scene.org, "api");
            const apex = yield* served(scene, web, "example.com");
            const app = yield* served(scene, web, "app.example.com");
            const before = yield* gatewayRevision;
            yield* domains.update(scene.admin, web.unit.id, apex.id, {
              originLock: true,
              redirect: { to: "https://app.example.com/", status: 308, preservePath: true },
            });
            const routed = yield* domains.update(scene.admin, web.unit.id, app.id, {
              routes: [{ path: "/api/*", portId: api.port.id, stripPrefix: true }],
            });
            assert.deepStrictEqual(routed.kind === "http" && routed.routes, [
              { path: "/api/*", portId: api.port.id, unitId: api.unit.id, stripPrefix: true },
            ]);
            const revised = yield* gatewayRevision;
            assert.isAbove(revised, before);

            const status = yield* caddySync.reconcileNow;
            assert.strictEqual(status.appliedRevision, revised);
            const apexRoutes = yield* routesFor("example.com");
            assert.strictEqual(apexRoutes.length, 2, "the origin lock, then the redirect");
            assert.deepStrictEqual(at(apexRoutes[0], "handle", 0), {
              handler: "static_response",
              status_code: 403,
              close: true,
            });
            const apex2 = yield* servedRoute("example.com");
            assert.deepStrictEqual(at(apex2, "handle"), [
              {
                handler: "static_response",
                status_code: 308,
                headers: { Location: ["https://app.example.com{http.request.uri}"] },
              },
            ]);
            const app2 = yield* servedRoute("app.example.com");
            const subroute = at(app2, "handle", 0);
            assert.strictEqual(at(subroute, "handler"), "subroute");
            assert.deepStrictEqual(at(subroute, "routes", 0, "match"), [
              { path: ["/api", "/api/*"] },
            ]);
            assert.deepStrictEqual(at(subroute, "routes", 0, "handle", 0), {
              handler: "rewrite",
              strip_path_prefix: "/api",
            });
            assert.deepStrictEqual(at(subroute, "routes", 0, "handle", 1, "upstreams"), [
              { dial: `${api.unit.bridgeIp}:8080` },
            ]);
            assert.deepStrictEqual(at(subroute, "routes", 1, "handle", 0, "upstreams"), [
              { dial: `${web.unit.bridgeIp}:8080` },
            ]);
            const fences = yield* select`SELECT value FROM gateway_fence WHERE kind = 'address'`;
            assert.deepInclude(
              Arr.map(fences, (row) => row[0]),
              web.unit.bridgeIp,
              "turning a domain into a redirect fences the address it proxied to",
            );

            yield* units.removePort(scene.admin, api.unit.id, api.port.id);
            const after = yield* caddySync.reconcileNow;
            const final = yield* gatewayRevision;
            assert.strictEqual(after.appliedRevision, final);
            const app3 = yield* servedRoute("app.example.com");
            assert.deepStrictEqual(at(app3, "handle", 0, "upstreams"), [
              { dial: `${web.unit.bridgeIp}:8080` },
            ]);
            const listed = yield* domains.list(scene.admin, web.unit.id);
            const kept = listed.value.find((domain) => domain.id === app.id);
            assert.deepStrictEqual(kept?.kind === "http" && kept.routes, []);
            const history = yield* select`
              SELECT count(*) FROM history_entry WHERE verb = 'domain.routing.changed'
            `;
            assert.strictEqual(Number(history[0]?.[0]), 2);
          }),
        ),
    );

    it.effect(
      "tells a referring domain its route went, with its port or its unit, at a new route revision",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const units = yield* Units;
            const web = yield* httpUnit(scene.admin, scene.org, "web");
            const api = yield* httpUnit(scene.admin, scene.org, "api");
            const admin = yield* httpUnit(scene.admin, scene.org, "admin");
            const app = yield* served(scene, web, "app.example.com");
            const routed = yield* domains.update(scene.admin, web.unit.id, app.id, {
              routes: [
                { path: "/api/*", portId: api.port.id, stripPrefix: false },
                { path: "/admin/*", portId: admin.port.id, stripPrefix: false },
              ],
            });
            assert(routed.kind === "http");
            const live = yield* (yield* EventBus).subscribe({});
            /** The `domain.changed` revisions announced for `app` since the last call. */
            const announced = Effect.map(Queue.takeAll(live), (signals) =>
              Arr.filterMap(signals, (signal) =>
                signal._tag === "event" &&
                signal.event.type === "domain.changed" &&
                signal.event.resourceId === app.id
                  ? Result.succeed(signal.event.revision)
                  : Result.failVoid,
              ),
            );
            const current = Effect.map(domains.list(scene.admin, web.unit.id), (listed) => {
              const found = listed.value.find((domain) => domain.id === app.id);
              assert(found?.kind === "http");
              return found;
            });

            yield* units.removePort(scene.admin, api.unit.id, api.port.id);
            const portGone = yield* current;
            assert.strictEqual(portGone.routeRevision, routed.routeRevision + 1);
            assert.deepStrictEqual(
              Arr.map(portGone.routes, (route) => route.path),
              ["/admin/*"],
            );
            const portAnnounced = yield* announced;
            assert.deepStrictEqual(portAnnounced, [portGone.routeRevision]);

            yield* TestCatalog.retire(admin.unit.id);
            const unitGone = yield* current;
            assert.strictEqual(unitGone.routeRevision, portGone.routeRevision + 1);
            assert.deepStrictEqual(unitGone.routes, []);
            const unitAnnounced = yield* announced;
            assert.deepStrictEqual(unitAnnounced, [unitGone.routeRevision]);
          }),
        ),
    );

    it.effect(
      "refuses routes to a unit the caller may not change, or of another organisation",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const organisations = yield* Organisations;
            const web = yield* httpUnit(scene.admin, scene.org, "web");
            const api = yield* httpUnit(scene.admin, scene.org, "api");
            const bob = yield* join(
              scene.admin,
              "bob",
              Access.unitScope(web.unit.id),
              Access.OWNER_ROLE_ID,
            );
            const routes = [{ path: "/api/*", portId: api.port.id, stripPrefix: false }];
            const asBob = yield* refusal(
              domains.claim(bob.principal, web.unit.id, {
                portId: web.port.id,
                hostname: "app.example.com",
                routes,
              }),
            );
            assert.include(["Forbidden", "NotFound"], asBob);
            const friends = yield* organisations.create(scene.admin, {
              name: "friends",
              budget: TestAccess.BUDGET,
            });
            const theirs = yield* httpUnit(scene.admin, friends.id, "theirs");
            const foreign = yield* domains
              .claim(scene.admin, web.unit.id, {
                portId: web.port.id,
                hostname: "app.example.com",
                routes: [{ path: "/api/*", portId: theirs.port.id, stripPrefix: false }],
              })
              .pipe(Effect.flip);
            assert.deepInclude(foreign, { _tag: "Invalid", pointer: "/routes/0/portId" });
            const claimed = yield* domains.claim(scene.admin, web.unit.id, {
              portId: web.port.id,
              hostname: "app.example.com",
              routes,
            });
            assert.strictEqual(claimed.domain.kind === "http" && claimed.domain.routes.length, 1);
          }),
        ),
    );
  });

  describe("gateway/CaddySync log rotation", () => {
    /** The config as an alloco that set no rotation rendered it. */
    const unrolled = (config: unknown) => {
      const logs = at(config, "logging", "logs");
      return GatewayConfig.canonical({
        ...Object(config),
        logging: {
          logs: Object.fromEntries(
            Object.entries(Object(logs)).map(([name, log]) => [
              name,
              {
                ...Object(log),
                writer: Object.fromEntries(
                  Object.entries(Object(at(log, "writer"))).filter(
                    ([key]) => !key.startsWith("roll_"),
                  ),
                ),
              },
            ]),
          ),
        },
      });
    };

    const openNow = Effect.flatMap(FakeCaddy.FakeCaddyControl, (control) =>
      Effect.map(control.openLogs, (held) => Object.fromEntries(held)),
    );

    const wanted = Effect.gen(function* () {
      const control = yield* FakeCaddy.FakeCaddyControl;
      return yield* Effect.map(control.applied, (all) => all.at(-1));
    });

    const policies = (config: unknown) =>
      Object.fromEntries(
        GatewayConfig.logFilesOf(GatewayConfig.canonical(config)).map(([file, policy]) => [
          file,
          policy,
        ]),
      );

    it.effect("reopens the log files a gateway opened under another rotation, once", () =>
      onGateway(() =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const current = yield* wanted;
          const asked = policies(current);
          assert.lengthOf(Object.keys(asked), 2, "an access log and a TLS log");
          const opened = yield* openNow;
          assert.deepStrictEqual(opened, asked);

          // A gateway that outlived an upgrade: running its old config, with its writers open.
          yield* control.tamper(unrolled(current));
          const stale = yield* openNow;
          assert.notDeepEqual(stale, asked);
          const before = (yield* control.applied).length;

          const status = yield* caddySync.reconcileNow;
          assert.strictEqual(stateOf(status), "synced");
          const reopened = yield* openNow;
          assert.deepStrictEqual(
            reopened,
            asked,
            "the rotation in the config is the one the writers run",
          );
          const pushed = (yield* control.applied).slice(before);
          assert.lengthOf(pushed, 2, "one load to let the files go, one to bring them back");
          assert.deepStrictEqual(policies(pushed[0]), {}, "the first leaves them out");
          assert.deepStrictEqual(pushed[1], current);

          // Nothing is left to do: no load, whoever asks.
          const attempts = yield* control.attempts;
          yield* caddySync.resync;
          yield* caddySync.reconcileNow;
          const after = yield* control.attempts;
          assert.strictEqual(after, attempts);
        }),
      ),
    );

    it.effect("pushes a changed route once, leaving writers that already agree open", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const before = (yield* control.applied).length;
          const target = yield* httpUnit(scene.admin, scene.org);
          yield* served(scene, target, "plain.example.com");
          yield* caddySync.reconcileNow;
          assert.lengthOf((yield* control.applied).slice(before), 1);
        }),
      ),
    );

    it.effect("takes a gateway restarted half-way straight to the config", () =>
      onGateway(() =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const current = yield* wanted;
          // The gateway holds the config without log files (the first of the two loads) and is
          // told nothing of the second.
          yield* control.tamper(
            GatewayConfig.withoutLogFiles(unrolled(current), Object.keys(policies(current))),
          );
          const before = (yield* control.applied).length;
          yield* caddySync.reconcileNow;
          assert.lengthOf((yield* control.applied).slice(before), 1);
          const held = yield* openNow;
          assert.deepStrictEqual(held, policies(current));
        }),
      ),
    );

    const logsOpen = (expected: unknown, message?: string) =>
      Effect.map(openNow, (held) => assert.deepStrictEqual(held, expected, message));

    const becomes = (pass: Effect.Effect<Parameters<typeof stateOf>[0]>, state: string) =>
      Effect.map(pass, (status) => assert.strictEqual(stateOf(status), state));

    /** A config Caddy cannot start: the one the gateway is meant to run, whatever else it holds. */
    const refusesDesired = (desired: unknown, reason: string) =>
      Effect.flatMap(FakeCaddy.FakeCaddyControl, (control) =>
        control.rejectWhen((config) =>
          GatewayConfig.canonical(config) === GatewayConfig.canonical(desired) ? reason : undefined,
        ),
      );

    it.effect(
      "puts the running config back when Caddy refuses the new one after letting the files go",
      () =>
        onGateway(() =>
          Effect.gen(function* () {
            const caddySync = yield* CaddySync;
            const control = yield* FakeCaddy.FakeCaddyControl;
            const current = yield* wanted;
            yield* control.tamper(unrolled(current));
            const stale = yield* openNow;
            yield* refusesDesired(current, "cannot open the access log");

            const status = yield* caddySync.reconcileNow;
            assert.strictEqual(stateOf(status), "rejected");
            yield* logsOpen(stale, "the files keep the rotation they had, not none");

            // Refused with its logs intact: nothing more is loaded, whoever asks.
            const attempts = yield* control.attempts;
            yield* caddySync.reconcileNow;
            const after = yield* control.attempts;
            assert.strictEqual(after, attempts);

            // An operator's resync, once the cause is gone, takes the config through.
            yield* control.rejectWhen(() => undefined);
            yield* becomes(caddySync.resync, "synced");
            yield* logsOpen(policies(current));
          }),
        ),
    );

    /** Caddy takes the load that lets the files go, and the reply to it never arrives. */
    const losesRelease = (also: (config: unknown) => boolean = () => false) =>
      Effect.flatMap(FakeCaddy.FakeCaddyControl, (control) =>
        control.loseReplyWhen((config) =>
          GatewayConfig.logFilesOf(GatewayConfig.canonical(config)).length === 0 || also(config)
            ? "the connection broke"
            : undefined,
        ),
      );

    /** Caddy refused the config and runs `stale` with its logs; a changed one then goes through. */
    const backOnStale = Effect.fn("GatewayTest.backOnStale")(function* (
      scene: Scene,
      stale: string,
      opened: unknown,
    ) {
      const caddySync = yield* CaddySync;
      const control = yield* FakeCaddy.FakeCaddyControl;
      yield* becomes(caddySync.reconcileNow, "rejected");
      const running = yield* wanted;
      assert.strictEqual(GatewayConfig.canonical(running), stale, "the config from before");
      yield* logsOpen(opened, "the files keep the rotation they had, not none");

      // Refused with its logs intact: nothing more is loaded, whoever asks.
      const attempts = yield* control.attempts;
      yield* caddySync.reconcileNow;
      const after = yield* control.attempts;
      assert.strictEqual(after, attempts);

      yield* control.rejectWhen(undefined);
      yield* control.loseReplyWhen(undefined);
      const target = yield* httpUnit(scene.admin, scene.org);
      yield* served(scene, target, "plain.example.com");
      yield* becomes(caddySync.reconcileNow, "synced");
      const next = yield* wanted;
      assert.deepStrictEqual(
        Arr.flatMap(routesOf(next), (route) => listOf(hostsOf(route))),
        ["plain.example.com"],
      );
      yield* logsOpen(policies(next));
    });

    it.effect("puts the running config back when the reply letting the files go was lost", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const control = yield* FakeCaddy.FakeCaddyControl;
          const current = yield* wanted;
          const stale = unrolled(current);
          yield* control.tamper(stale);
          const opened = yield* openNow;
          yield* losesRelease();
          yield* refusesDesired(current, "cannot open the access log");
          yield* backOnStale(scene, stale, opened);
        }),
      ),
    );

    it.effect(
      "puts the running config back when the replies letting the files go and back were lost",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const control = yield* FakeCaddy.FakeCaddyControl;
            const current = yield* wanted;
            const stale = unrolled(current);
            yield* control.tamper(stale);
            const opened = yield* openNow;
            yield* losesRelease((config) => GatewayConfig.canonical(config) === stale);
            yield* refusesDesired(current, "cannot open the access log");
            yield* backOnStale(scene, stale, opened);
          }),
        ),
    );

    it.effect("takes the config Caddy ran although the replies to both loads were lost", () =>
      onGateway(() =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const current = yield* wanted;
          yield* control.tamper(unrolled(current));
          yield* losesRelease(
            (config) => GatewayConfig.canonical(config) === GatewayConfig.canonical(current),
          );
          yield* becomes(caddySync.reconcileNow, "synced");
          yield* logsOpen(policies(current));
          const attempts = yield* control.attempts;
          yield* caddySync.reconcileNow;
          const after = yield* control.attempts;
          assert.strictEqual(after, attempts);
        }),
      ),
    );

    it.effect(
      "keeps trying the config while the files are released and could not be put back",
      () =>
        onGateway(() =>
          Effect.gen(function* () {
            const caddySync = yield* CaddySync;
            const control = yield* FakeCaddy.FakeCaddyControl;
            const current = yield* wanted;
            yield* control.tamper(unrolled(current));
            yield* control.rejectWhen((config) =>
              GatewayConfig.logFilesOf(GatewayConfig.canonical(config)).length > 0
                ? "cannot open the log directory"
                : undefined,
            );

            const failed = yield* caddySync.reconcileNow;
            assert.notStrictEqual(stateOf(failed), "synced");
            yield* logsOpen({}, "Caddy runs without logs for now");

            // The cause goes: the next pass brings the config, not an answer remembered from before.
            yield* control.rejectWhen(() => undefined);
            yield* becomes(caddySync.reconcileNow, "synced");
            yield* logsOpen(policies(current));
          }),
        ),
    );

    it.effect(
      "brings the config on the next pass after a failure that leaves the files released",
      () =>
        onGateway(() =>
          Effect.gen(function* () {
            const caddySync = yield* CaddySync;
            const control = yield* FakeCaddy.FakeCaddyControl;
            const current = yield* wanted;
            yield* control.tamper(unrolled(current));
            yield* control.failWhen((config) =>
              GatewayConfig.canonical(config) === GatewayConfig.canonical(current)
                ? "boom"
                : undefined,
            );
            const failed = yield* caddySync.reconcileNow;
            assert.strictEqual(stateOf(failed), "pending");
            yield* logsOpen({});

            yield* control.failWhen(() => undefined);
            yield* becomes(caddySync.reconcileNow, "synced");
            yield* logsOpen(policies(current));
          }),
        ),
    );

    it.effect("puts the logs back for an alloco restarted while Caddy ran without them", () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const dns = emptyDns();
        const { stale, opened, step } = yield* Effect.gen(function* () {
          const { admin } = yield* TestAccess.bootstrapped;
          const control = yield* FakeCaddy.FakeCaddyControl;
          yield* control.nextAttempt;
          // A panel route, so the config to put back carries this run's proxy token.
          yield* (yield* Domains).setPanelHostname(admin, { hostname: "panel.example.com" });
          yield* (yield* CaddySync).reconcileNow;
          const current = yield* wanted;
          assert.isString(proxyTokenOf(current));
          const stale = unrolled(current);
          yield* control.tamper(stale);
          const opened = yield* openNow;
          yield* control.failWhen((config) =>
            GatewayConfig.canonical(config) === GatewayConfig.canonical(current)
              ? "boom"
              : undefined,
          );
          yield* (yield* CaddySync).reconcileNow;
          yield* logsOpen({}, "alloco stops between the two loads");
          const step = yield* wanted;
          return { stale, opened, step: GatewayConfig.canonical(step) };
        }).pipe(TestStore.boot(stack(directory, dns)));

        // Caddy kept running the config without logs, and refuses what the new alloco renders.
        yield* Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          yield* becomes(caddySync.reconcileNow, "rejected");
          yield* logsOpen(opened, "the files keep the rotation they had, not none");
          // Put back as it was, but proving its requests with this run's token, not the last one's.
          const running = yield* wanted;
          const token = proxyTokenOf(running);
          assert.isString(token);
          const before = yield* decodeConfig(stale);
          assert.notStrictEqual(token, proxyTokenOf(before));
          assert.isTrue(caddySync.verifyProxy(String(token)));
          assert.strictEqual(
            GatewayConfig.canonical(running),
            GatewayConfig.withProxyToken(stale, Redacted.make(String(token))),
          );

          // Refused with its logs intact: nothing more is loaded, whoever asks.
          const attempts = yield* control.attempts;
          yield* caddySync.reconcileNow;
          const after = yield* control.attempts;
          assert.strictEqual(after, attempts);
        }).pipe(
          TestStore.boot(
            stack(directory, dns, {
              running: step,
              rejectWhen: (config) =>
                GatewayConfig.logFilesOf(GatewayConfig.canonical(config)).length > 0 &&
                GatewayConfig.canonical(policies(config)) !==
                  GatewayConfig.canonical(Object.fromEntries(GatewayConfig.logFilesOf(stale)))
                  ? "cannot open the access log"
                  : undefined,
            }),
          ),
        );
      }),
    );

    it.effect("boots past a saved log release it cannot read, and forgets it", () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const dns = emptyDns();
        yield* TestAccess.bootstrapped.pipe(TestStore.boot(stack(directory, dns)));
        // Not a release, not even an object, and a release whose seal does not open.
        const unreadable = [
          '{"hash":1}',
          '"not a release"',
          '{"hash":"h","step":"s","sealed":"bm90IHNlYWxlZA=="}',
        ];
        for (const release of unreadable) {
          yield* writeRows(
            SqlClient.SqlClient.use(
              (sql) => sql`
                UPDATE installation
                SET settings_json = json_set(settings_json, '$.gatewayRelease', json(${release}))
                WHERE singleton = 1
              `,
            ),
          ).pipe(TestStore.boot(stack(directory, dns)));
          yield* Effect.gen(function* () {
            yield* becomes((yield* CaddySync).reconcileNow, "synced");
            const rows = yield* select`
              SELECT json_type(settings_json, '$.gatewayRelease') FROM installation
            `;
            assert.isNull(rows[0]?.[0] ?? null, release);
          }).pipe(TestStore.boot(stack(directory, dns)));
        }
      }),
    );

    it.effect("retries forgetting a saved release while Caddy keeps the overlay running", () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const dns = emptyDns();
        const releaseOf = Effect.map(
          select`SELECT json_type(settings_json, '$.gatewayRelease') FROM installation`,
          (rows) => rows[0]?.[0] ?? null,
        );
        // A release this run cannot use, and a disk that refuses to forget it at first.
        yield* Effect.gen(function* () {
          yield* TestAccess.bootstrapped;
          yield* writeRows(
            SqlClient.SqlClient.use(
              (sql) => sql`
                UPDATE installation
                SET settings_json = json_set(settings_json, '$.gatewayRelease', json('"stale"'))
                WHERE singleton = 1
              `,
            ),
          );
          yield* writeRows(
            SqlClient.SqlClient.use(
              (sql) => sql`
                CREATE TRIGGER keep_release BEFORE UPDATE ON installation
                WHEN json_type(OLD.settings_json, '$.gatewayRelease') IS NOT NULL
                  AND json_type(NEW.settings_json, '$.gatewayRelease') IS NULL
                BEGIN SELECT RAISE(ABORT, 'disk full'); END
              `,
            ),
          );
        }).pipe(TestStore.boot(stack(directory, dns)));

        dns.overlay.current = Option.some('{"handlers":[{"handler":"appsec"}]}');
        yield* Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const applied = yield* caddySync.reconcileNow;
          assert.strictEqual(applied.overlay.state, "applied");
          const kept = yield* releaseOf;
          assert.isNotNull(kept);

          yield* writeRows(SqlClient.SqlClient.use((sql) => sql`DROP TRIGGER keep_release`));
          // Caddy already runs the overlaid config: the pass still forgets the release.
          const again = yield* caddySync.reconcileNow;
          assert.strictEqual(again.overlay.state, "applied");
          const forgotten = yield* releaseOf;
          assert.isNull(forgotten);
        }).pipe(TestStore.boot(stack(directory, dns)));
      }),
    );

    it.effect("leaves the last good config for a Caddy restarted between the two loads", () =>
      onGateway(() =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const current = yield* wanted;
          yield* control.tamper(unrolled(current));
          yield* control.failWhen((config) =>
            GatewayConfig.canonical(config) === GatewayConfig.canonical(current)
              ? "boom"
              : undefined,
          );
          yield* caddySync.reconcileNow;
          yield* logsOpen({});

          // Caddy, restarted with --resume, boots what it saved last: not the config without logs.
          yield* control.resume;
          yield* logsOpen(policies(current));
          yield* control.failWhen(() => undefined);
          yield* becomes(caddySync.reconcileNow, "synced");
        }),
      ),
    );

    it.effect("still brings the config when Caddy refuses to let the files go", () =>
      onGateway(() =>
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const current = yield* wanted;
          yield* control.tamper(unrolled(current));
          yield* control.rejectWhen((config) =>
            GatewayConfig.logFilesOf(GatewayConfig.canonical(config)).length === 0
              ? "no logs, no config"
              : undefined,
          );
          const status = yield* caddySync.reconcileNow;
          assert.strictEqual(stateOf(status), "synced");
          const pushed = yield* wanted;
          assert.deepStrictEqual(pushed, current);
        }),
      ),
    );
  });
});
