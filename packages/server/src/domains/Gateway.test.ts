import { Access, DnsWarnings, Ids, type System } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import { Organisations } from "#access/Organisations.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { join, refusal, select } from "#access/TestAccess.ts";
import { Integrations } from "#catalog/Integrations.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { Units } from "#catalog/Units.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
// fallow-ignore-next-line boundary-violation -- the tests save CrowdSec as the API does.
import * as NodeSettings from "#system/NodeSettings.ts";

import * as GatewayConfig from "./CaddyConfig.ts";
import { CaddySync } from "./CaddySync.ts";
import { CrowdSec } from "./CrowdSec.ts";
import { Domains } from "./Domains.ts";
import * as FakeCaddy from "./FakeCaddy.ts";
import { GatewayCertificates } from "./GatewayCertificates.ts";
import { stateOf } from "./GatewayStatus.ts";
import * as TestCloudflare from "./TestCloudflare.ts";

const {
  httpUnit,
  NODE_IP,
  TOKEN,
  cloudflare,
  claim: claimHttp,
  emptyDns,
  PANEL_PORT,
  lastAppliedCaddyConfig: lastApplied,
} = TestCatalog;
type Scene = TestCatalog.Scene;

const decodeVersion = Schema.decodeUnknownEffect(Ids.SecretVersionId);
const decodeConfig = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const { at, listOf, routesOf } = FakeCaddy;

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

/** The handler naming `unit` on the access log line of each request it answers. */
const tagged = (unit: string) => ({
  handler: "log_append",
  key: GatewayConfig.UNIT_FIELD,
  value: unit,
});

const options = {
  panelHostnames: ["console.example.net", "127.0.0.1"],
  checkEvery: Duration.seconds(30),
};
const onGateway = TestCatalog.gatewayTest(options);
const stack = (
  directory: string,
  dns: ReturnType<typeof emptyDns>,
  caddy: FakeCaddy.FakeCaddyOptions = {},
) => TestCatalog.stack(directory, dns, { ...options, caddy });

/** Claims `hostname` on the unit's port and points its DNS here, so the gateway serves it. */
const served = Effect.fn("GatewayTest.served")(function* (
  scene: Scene,
  target: TestCatalog.Target,
  hostname: string,
  dnsIntegrationId?: Ids.IntegrationId,
) {
  const { domain, state } = yield* TestCatalog.claimAndPoint(
    scene,
    target,
    hostname,
    dnsIntegrationId,
  );
  assert.strictEqual(state, "active");
  return domain;
});

const servedByDns01 = Effect.fn("GatewayTest.servedByDns01")(function* (scene: Scene) {
  const integration = yield* cloudflare(scene);
  const target = yield* httpUnit(scene.admin, scene.org);
  yield* served(scene, target, "*.example.com", integration.id);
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

/** The panel's DNS integration and origin lock as the node holds them. */
const panelSettings = Effect.map(
  select`
    SELECT json_extract(settings_json, '$.gateway.panelDnsIntegrationId'),
      json_extract(settings_json, '$.gateway.panelOriginLock')
    FROM installation
  `,
  (rows) => rows[0],
);

/** Saves CrowdSec in the node settings, as the API does. */
const saveCrowdsec = Effect.fn("GatewayTest.saveCrowdsec")(function* (
  crowdsec: System.CrowdSecUpdate | null,
) {
  const settings = yield* NodeSettings.NodeSettings;
  const commits = yield* CommitCoordinator;
  const { revision } = yield* ReadDb.use((db) => db.read(settings.read));
  yield* commits.commit(
    Effect.map(settings.write({ revision, crowdsec }, 1), ({ hotUpdates }) => ({
      result: undefined,
      hotUpdates,
    })),
  );
}, Effect.provide(NodeSettings.defaults));

const guards = (config: unknown) => GatewayConfig.canonical(config).includes('"crowdsec"');

/** The routes of the last config Caddy took. */
const lastRoutes = Effect.map(lastApplied, routesOf);

layer(TestStore.platform, { buildPerTest: true })("catalog gateway", (it) => {
  describe("catalog/Integrations", () => {
    it.effect(
      "seals the token write-only into the organisation's scope and never reads it back",
      onGateway(function* ({ admin, org }) {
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
    );

    it.effect(
      "sends a git token to one https host and path, and nowhere else",
      onGateway(function* ({ admin, org }) {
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
    );

    it.effect(
      "takes an s3 origin, a readable access key id and a write-only secret",
      onGateway(function* ({ admin, org }) {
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
      }),
    );

    it.effect(
      "keeps one organisation's integrations out of another's reach",
      onGateway(function* (scene) {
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
    );
  });

  describe("domains/Domains", () => {
    it.effect(
      "claims on an HTTP port, bumping the gateway revision in the same commit",
      onGateway(function* (scene) {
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

        // Claimed later: the first claim stays the server's primary domain.
        yield* TestClock.adjust("1 millis");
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
    );

    it.effect(
      "refuses malformed, IP, bare wildcard, non-HTTP, taken and reserved names",
      onGateway(function* (scene) {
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
            // `_alloco-verify.` would make its TXT record's name longer than 253 characters.
            claim(`${"a.".repeat(118)}com`),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(refusals, [
          ...Arr.replicate("Invalid", 10),
          "Conflict",
          "Invalid",
          "Invalid",
        ]);
      }),
    );

    it.effect(
      "keeps the panel off a verified claim's name, and drops an unverified squatter",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const proved = yield* httpUnit(scene.admin, scene.org, "proved");
        yield* served(scene, proved, "taken.example.com");
        const refused = yield* refusal(
          domains.setPanelHostname(scene.admin, { hostname: "taken.example.com" }),
        );
        assert.strictEqual(refused, "Conflict");

        const squatter = yield* httpUnit(scene.admin, scene.org, "squatter");
        const squatted = yield* claimHttp(scene, squatter, "panel.example.com");
        assert.isNull(squatted.verification.verifiedAt);
        const live = yield* (yield* EventBus).subscribe({});
        yield* domains.setPanelHostname(scene.admin, { hostname: "panel.example.com" });
        const panel = yield* domains.panelHostname;
        assert.strictEqual(panel, "panel.example.com");
        const left = yield* domains.list(scene.admin, squatter.unit.id);
        assert.deepStrictEqual(left.value, []);
        const signals = yield* Queue.takeAll(live);
        const announced = Arr.filterMap(signals, (signal) =>
          signal._tag === "event" &&
          (signal.event.resourceId === squatted.id || signal.event.resourceId === squatter.unit.id)
            ? Result.succeed(signal.event.type)
            : Result.failVoid,
        );
        assert.deepStrictEqual(announced, ["resource.deleted", "resource.changed"]);
      }),
    );

    it.effect(
      "issues the panel's certificate through a Cloudflare zone, behind its edge",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const integrations = yield* Integrations;
        const integration = yield* cloudflare(scene);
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
        const [, lock] = routesOf(yield* decodeConfig(issuing));
        assert.deepStrictEqual(hostsOf(lock), ["panel.example.com"]);
        assert.strictEqual(at(lock, "handle", 0, "status_code"), 403);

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

        const again = yield* cloudflare(scene);
        yield* domains.setPanelHostname(scene.admin, {
          hostname: "panel.example.com",
          dnsIntegrationId: again.id,
          originLock: true,
        });
        yield* domains.setPanelHostname(scene.admin, { hostname: null });
        const cleared = yield* panelSettings;
        assert.deepStrictEqual(cleared, [null, 0]);
      }),
    );

    it.effect(
      "keeps wildcard claims one label away from the panel and inside their integration's zone",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const target = yield* httpUnit(scene.admin, scene.org);
        const zone = yield* cloudflare(scene, scene.org, "example.net");
        const claim = (hostname: string) =>
          claimHttp(scene, target, hostname, { dnsIntegrationId: zone.id });
        yield* domains.setPanelHostname(scene.admin, { hostname: "deep.panel.example.net" });
        // console.example.net is reserved by ALLOCO_ORIGINS.
        for (const hostname of [
          "Console.Example.NET.",
          "*.example.net",
          "*.panel.example.net",
          "*.example.com",
        ]) {
          const denied = yield* refusal(claim(hostname));
          assert.strictEqual(denied, "Invalid", hostname);
        }
        yield* claimHttp(scene, target, "shop.example.net");
        yield* claim("*.console.example.net");
        yield* domains.setPanelHostname(scene.admin, { hostname: "deep.panel.example.org" });
        const other = yield* cloudflare(scene, scene.org, "example.org");
        yield* claimHttp(scene, target, "*.example.org", { dnsIntegrationId: other.id });
      }),
    );

    it.effect(
      "verifies a wildcard at its zone and holds that zone for its own project",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const integration = yield* cloudflare(scene);
        const owner = yield* httpUnit(scene.admin, scene.org, "owner");
        const other = yield* httpUnit(scene.admin, scene.org, "other");
        const claimOn = (
          target: TestCatalog.Target,
          hostname: string,
          dns01 = hostname.startsWith("*."),
        ) => claimHttp(scene, target, hostname, dns01 ? { dnsIntegrationId: integration.id } : {});

        yield* claimOn(other, "shop.a.example.com");
        const wildcard = yield* claimOn(owner, "*.a.example.com");
        assert.strictEqual(wildcard.verification.name, "_alloco-verify.a.example.com");
        assert.strictEqual(
          yield* refusal(
            domains.update(scene.admin, owner.unit.id, wildcard.id, { primary: true }),
          ),
          "Invalid",
        );
        const unpointed = yield* domains.checkDns(wildcard.id);
        assert.strictEqual(unpointed, "waiting_for_dns");
        scene.records.set("alloco-dns-check.a.example.com", [NODE_IP]);
        const proved = yield* domains.checkDns(wildcard.id);
        assert.strictEqual(proved, "active", "the organisation's own Cloudflare zone proves it");
        const left = yield* domains.list(scene.admin, other.unit.id);
        assert.deepStrictEqual(left.value, [], "the unverified claim is gone");

        for (const hostname of [
          "shop.a.example.com",
          "a.example.com",
          "x.y.a.example.com",
          "*.c.a.example.com",
        ]) {
          const denied = yield* refusal(claimOn(other, hostname));
          assert.strictEqual(denied, "Conflict", hostname);
        }
        const attached = yield* refusal(claimOn(other, "login.a.example.com", true));
        assert.strictEqual(attached, "Conflict");

        for (const hostname of [
          "api.a.example.com",
          "a.example.com",
          "deep.api.a.example.com",
          "*.b.a.example.com",
        ]) {
          yield* claimOn(owner, hostname);
        }

        // A wildcard cannot cover a name another project already holds, either.
        yield* served(scene, other, "sub.c.example.com");
        yield* served(scene, other, "d.example.com");
        for (const hostname of ["*.c.example.com", "*.d.example.com", "*.example.com"]) {
          const denied = yield* refusal(claimOn(owner, hostname));
          assert.strictEqual(denied, "Conflict", hostname);
        }
        yield* claimOn(other, "shop.e.example.com");
      }),
    );

    it.effect(
      "keeps an active route whose DNS moved away, warns since when, and clears once back",
      onGateway(function* (scene) {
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
    );

    it.effect(
      "reports a certificate only once the gateway serves one, and a failing one alone",
      onGateway(function* (scene) {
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
    );

    it.effect(
      "raises certificate_failed once on the server a failing name routes to, and resolves it when one is served",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const certificates = yield* GatewayCertificates;
        const control = yield* FakeCaddy.FakeCaddyControl;
        const target = yield* httpUnit(scene.admin, scene.org);
        yield* served(scene, target, "bad.example.com");
        yield* caddySync.reconcileNow;
        const alerts = select`
          SELECT kind, scope, subject, occurrences, resolved_at IS NOT NULL AS resolved FROM alert
        `;
        yield* control.failIssuance("bad.example.com", "acme: rate limited");
        // One failed look may be a certificate on its way: it takes two in a row.
        yield* certificates.checkNow;
        assert.deepStrictEqual(yield* alerts, []);
        yield* certificates.checkNow;
        const raised = [
          "certificate_failed",
          `unit:${target.unit.id}`,
          "domain:bad.example.com",
          1,
        ] as const;
        assert.deepStrictEqual(yield* alerts, [[...raised, 0]]);
        const [summary] = yield* select`SELECT summary FROM alert`;
        assert.include(summary?.[0], "acme: rate limited");

        yield* control.issue("bad.example.com", (yield* Clock.currentTimeMillis) + 90 * 86_400_000);
        yield* certificates.checkNow;
        assert.deepStrictEqual(yield* alerts, [[...raised, 1]]);
      }),
    );

    it.effect(
      "raises nothing for a name whose DNS does not point here yet: no certificate can be issued",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const certificates = yield* GatewayCertificates;
        const control = yield* FakeCaddy.FakeCaddyControl;
        const target = yield* httpUnit(scene.admin, scene.org);
        yield* served(scene, target, "early.example.com");
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`
              UPDATE domain_claim SET dns_lost_at = 1, dns_lost_detail = ${DnsWarnings.NOT_POINTING}
              WHERE hostname = 'early.example.com'
            `,
          ),
        );
        yield* caddySync.reconcileNow;
        yield* control.failIssuance("early.example.com", "acme: no such host");
        yield* certificates.checkNow;
        yield* certificates.checkNow;
        yield* certificates.checkNow;
        assert.deepStrictEqual(yield* select`SELECT kind FROM alert`, []);
        // Proven through a DNS integration instead, it needs no address here: failing is a problem.
        const integration = yield* cloudflare(scene);
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`
              UPDATE domain_claim SET dns_integration_id = ${integration.id}
              WHERE hostname = 'early.example.com'
            `,
          ),
        );
        yield* certificates.checkNow;
        assert.deepStrictEqual(yield* select`SELECT kind FROM alert`, [["certificate_failed"]]);
      }),
    );

    it.effect(
      "keeps a certificate problem open across a restart until Caddy's routes are known",
      () =>
        Effect.gen(function* () {
          const directory = yield* TestStore.dataDir;
          const dns = emptyDns();
          const open = select`SELECT kind FROM alert WHERE resolved_at IS NULL`;
          yield* Effect.gen(function* () {
            const scene = { ...(yield* TestAccess.bootstrapped), ...dns };
            const certificates = yield* GatewayCertificates;
            const target = yield* httpUnit(scene.admin, scene.org);
            yield* served(scene, target, "bad.example.com");
            yield* (yield* CaddySync).reconcileNow;
            const control = yield* FakeCaddy.FakeCaddyControl;
            yield* control.failIssuance("bad.example.com", "acme: down");
            yield* certificates.checkNow;
            yield* certificates.checkNow;
            const raised = yield* open;
            assert.deepStrictEqual(raised, [["certificate_failed"]]);
          }).pipe(TestStore.boot(stack(directory, dns)));
          yield* Effect.gen(function* () {
            // Booted, Caddy's routes not rendered yet: the name is not unrouted, only unknown.
            const status = yield* (yield* CaddySync).status;
            assert.isNull(status.desiredHash);
            yield* (yield* GatewayCertificates).checkNow;
            const kept = yield* open;
            assert.deepStrictEqual(kept, [["certificate_failed"]]);
          }).pipe(TestStore.boot(stack(directory, dns)));
        }),
    );
  });

  describe("domains/Domains verification", () => {
    it.effect(
      "activates only once the claim's own TXT record is published",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const mine = yield* httpUnit(scene.admin, scene.org, "mine");
        const theirs = yield* httpUnit(scene.admin, scene.org, "theirs");
        const hostname = "app.example.com";
        // An existing address pointing here does not give a squatter the name.
        scene.records.set(hostname, [NODE_IP]);
        const rival = yield* claimHttp(scene, theirs, hostname);
        const squatting = yield* domains.checkDns(rival.id);
        assert.strictEqual(squatting, "waiting_for_dns");
        const claimed = yield* claimHttp(scene, mine, hostname);
        const { name, value } = claimed.verification;
        assert.strictEqual(name, "_alloco-verify.app.example.com");
        assert.match(value, /^alloco-verify=[0-9a-f]{32}$/u);
        assert.isNull(claimed.verification.verifiedAt);
        assert.notStrictEqual(rival.verification.value, value);

        scene.txt.set(name, [[rival.verification.value], ["v=spf1 -all"]]);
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

        const left = yield* domains.list(scene.admin, theirs.unit.id);
        assert.deepStrictEqual(left.value, []);
        const gone = yield* refusal(domains.checkDns(rival.id));
        assert.strictEqual(gone, "NotFound");
        const again = yield* refusal(claimHttp(scene, theirs, hostname));
        assert.strictEqual(again, "Conflict");
        yield* (yield* CaddySync).reconcileNow;
        const routes = yield* lastRoutes;
        assert.deepInclude(Arr.map(routes, hostsOf), [hostname]);
      }),
    );
  });

  describe("domains/CaddySync", () => {
    it.effect(
      "pushes once at boot, then only on change, to each unit's static bridge address",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const control = yield* FakeCaddy.FakeCaddyControl;
        const before = (yield* control.applied).length;
        const target = yield* httpUnit(scene.admin, scene.org);
        yield* served(scene, target, "play.example.com");
        const status = yield* caddySync.reconcileNow;
        assert.lengthOf(
          (yield* control.applied).slice(before),
          1,
          "unchanged log writers stay open",
        );
        const revision = yield* gatewayRevision;
        assert.strictEqual(status.appliedRevision, revision);
        assert.strictEqual(status.desiredRevision, status.appliedRevision);
        assert.isNull(status.lastError);
        const route = (yield* lastRoutes).at(-1);
        assert.deepStrictEqual(hostsOf(route), ["play.example.com"]);
        assert.deepStrictEqual(at(route, "handle", 0), tagged(target.unit.id));
        assert.deepStrictEqual(at(route, "handle", 1, "upstreams"), [
          { dial: `${target.unit.bridgeIp}:8080` },
        ]);

        const loads = yield* control.attempts;
        const reads = yield* control.reads;
        yield* caddySync.reconcileNow;
        yield* caddySync.reconcileNow;
        assert.deepStrictEqual(
          { attempts: yield* control.attempts, reads: yield* control.reads },
          { attempts: loads, reads: reads + 2 },
          "each pass reads Caddy back; one that runs the state is not reloaded",
        );
      }),
    );

    it.effect(
      "counts a load whose reply was lost by what Caddy runs, and pushes a later removal",
      onGateway(function* (scene) {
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
    );

    it.effect(
      "brings back what a restart, a hand edit or a hung socket took, with nobody asking",
      onGateway(function* (scene) {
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
    );

    it.effect(
      "tries a refused config again by itself, ever less often, until Caddy takes it",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const control = yield* FakeCaddy.FakeCaddyControl;
        yield* control.rejectWhen((config) =>
          routesOf(config).length > 1 ? "listen tcp :443: bind: address already in use" : undefined,
        );
        const target = yield* httpUnit(scene.admin, scene.org);
        yield* served(scene, target, "play.example.com");
        const refused = yield* caddySync.reconcileNow;
        assert.strictEqual(stateOf(refused), "rejected");
        yield* TestClock.adjust("2 minutes");
        const settled = yield* control.attempts;
        yield* TestClock.adjust("1 minute");
        const later = yield* control.attempts;
        assert.strictEqual(later, settled + 2, "every 30 seconds once backed off");
        yield* control.rejectWhen(undefined);
        yield* TestClock.adjust("30 seconds");
        const taken = yield* caddySync.status;
        assert.strictEqual(stateOf(taken), "synced");
        assert.strictEqual(taken.lastError, null);
      }),
    );

    it.effect(
      "serves without CrowdSec on a gateway that lacks its module, and tries again only now and then",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const control = yield* FakeCaddy.FakeCaddyControl;
        const url = "http://127.0.0.1:8080";
        const key = "bouncer-key-7";
        yield* control.rejectWhen((config) =>
          guards(config)
            ? `unknown module: http.handlers.crowdsec in ${GatewayConfig.canonical(config)}`
            : undefined,
        );
        yield* caddySync.refreshCloudflare;
        yield* saveCrowdsec({ url, key });
        const target = yield* httpUnit(scene.admin, scene.org);
        yield* served(scene, target, "play.example.com");
        const status = yield* caddySync.reconcileNow;
        assert.strictEqual(stateOf(status), "synced");
        assert.deepInclude(status, { lastError: null, failures: 0 });
        assert.include(status.crowdsecRefused?.detail ?? "", "unknown module");
        assert.notInclude(GatewayConfig.canonical(status), key);
        assert.deepStrictEqual(hostsOf((yield* lastRoutes).at(-1)), ["play.example.com"]);

        const loads = yield* control.attempts;
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual(yield* control.attempts, loads, "it is not asked again on each pass");
        yield* control.rejectWhen(undefined);
        yield* TestClock.adjust("6 minutes");
        assert.isTrue(guards(yield* lastApplied), "a gateway that got the module takes it");
        assert.isNull((yield* caddySync.status).crowdsecRefused);

        yield* saveCrowdsec(null);
        yield* caddySync.reconcileNow;
        assert.isFalse(guards(yield* lastApplied));
      }),
    );

    it.effect(
      "blames the rest of the config, not CrowdSec, when Caddy refuses it either way",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const control = yield* FakeCaddy.FakeCaddyControl;
        const target = yield* httpUnit(scene.admin, scene.org);
        yield* caddySync.refreshCloudflare;
        yield* control.rejectWhen(() => "listen tcp :443: bind: address already in use");
        yield* saveCrowdsec({ url: "http://127.0.0.1:8080", key: "bouncer-key-7" });
        yield* served(scene, target, "play.example.com");
        const status = yield* caddySync.reconcileNow;
        assert.strictEqual(stateOf(status), "rejected");
        assert.include(status.lastError?.detail ?? "", "address already in use");
        assert.isNull(status.crowdsecRefused);
      }),
    );

    it.effect(
      "takes CrowdSec back at the next check after a refusal that passed, but not on each change",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const control = yield* FakeCaddy.FakeCaddyControl;
        const target = yield* httpUnit(scene.admin, scene.org);
        yield* caddySync.refreshCloudflare;
        yield* caddySync.reconcileNow;
        yield* control.rejectWhen((config) =>
          guards(config) ? "provision http: too many open files" : undefined,
        );
        yield* saveCrowdsec({ url: "http://127.0.0.1:8080", key: "bouncer-key-7" });
        yield* caddySync.reconcileNow;
        const loads = yield* control.attempts;
        yield* served(scene, target, "play.example.com");
        yield* caddySync.reconcileNow;
        assert.strictEqual(yield* control.attempts, loads + 1, "only the new route is loaded");
        yield* control.rejectWhen(undefined);
        yield* TestClock.adjust("30 seconds");
        assert.isTrue(guards(yield* lastApplied));
        assert.isNull((yield* caddySync.status).crowdsecRefused);
      }),
    );

    it.effect(
      "changes routes without CrowdSec while its key cannot be read",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const crowdsec = yield* CrowdSec;
        const target = yield* httpUnit(scene.admin, scene.org);
        yield* caddySync.refreshCloudflare;
        yield* saveCrowdsec({ url: "http://127.0.0.1:8080", key: "bouncer-key-7" });
        yield* caddySync.reconcileNow;
        assert.isTrue(guards(yield* lastApplied));
        yield* (yield* CommitCoordinator).commit(
          WriteSql.use((sql) =>
            Effect.as(sql`DELETE FROM secret_version WHERE key_name = 'crowdsec:key'`, {
              result: undefined,
            }),
          ),
        );
        yield* served(scene, target, "play.example.com");
        const status = yield* caddySync.reconcileNow;
        assert.strictEqual(stateOf(status), "synced");
        assert.deepStrictEqual(hostsOf((yield* lastRoutes).at(-1)), ["play.example.com"]);
        assert.isFalse(guards(yield* lastApplied));
        assert.deepStrictEqual(yield* crowdsec.state(status), { state: "key_unreadable" });
      }),
    );

    it.effect(
      "asks CrowdSec only once Cloudflare's networks are known, or a ban could hit its edge",
      onGateway(function* () {
        const caddySync = yield* CaddySync;
        yield* saveCrowdsec({ url: "http://127.0.0.1:8080", key: "bouncer-key-7" });
        yield* caddySync.reconcileNow;
        assert.isFalse(guards(yield* lastApplied));
        yield* caddySync.refreshCloudflare;
        yield* caddySync.reconcileNow;
        assert.isTrue(guards(yield* lastApplied));
      }),
    );

    it.effect(
      "reaches a gateway that just started within a second, however long it was away",
      onGateway(function* () {
        const caddySync = yield* CaddySync;
        const control = yield* FakeCaddy.FakeCaddyControl;
        yield* control.setOffline(true);
        yield* caddySync.reconcileNow;
        yield* TestClock.adjust("5 minutes");
        yield* caddySync.forget;
        yield* caddySync.reconcileNow;
        yield* TestClock.adjust("100 millis");
        yield* control.restart;
        yield* control.setOffline(false);
        yield* TestClock.adjust("1 second");
        const status = yield* caddySync.status;
        assert.strictEqual(stateOf(status), "synced");
      }),
    );

    it.effect(
      "coalesces wakes during an in-flight load into one trailing pass",
      onGateway(function* (scene) {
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
    );

    it.effect(
      "saves Cloudflare's ranges once and trusts them from the next push",
      onGateway(function* () {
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
    );

    it.effect(
      "keeps DNS tokens and the proxy token out of every Caddy failure it reports",
      onGateway(function* (scene) {
        const caddySync = yield* CaddySync;
        const control = yield* FakeCaddy.FakeCaddyControl;
        yield* servedByDns01(scene);
        yield* (yield* Domains).setPanelHostname(scene.admin, { hostname: "panel.example.org" });
        yield* caddySync.reconcileNow;
        const pushed = yield* lastApplied;
        const proxyToken = proxyTokenOf(pushed);
        assert.isString(proxyToken);
        const believed = Arr.map(
          [String(proxyToken), "guess", "", undefined],
          caddySync.verifyProxy,
        );
        assert.deepStrictEqual(believed, [true, false, false, false], "only its own token");
        yield* control.failWhen((config) => `internal error: ${GatewayConfig.canonical(config)}`);
        // Someone emptied Caddy's config by hand: the next pass sends it all again.
        yield* control.tamper("{}");
        const status = yield* caddySync.reconcileNow;
        assert.strictEqual(status.lastError?.tag, "CaddyError");
        const reported = GatewayConfig.canonical(status);
        assert.notInclude(reported, TOKEN);
        assert.notInclude(reported, String(proxyToken));
        assert.include(status.lastError?.detail ?? "", "‹redacted›");
      }),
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
      onGateway(function* (scene) {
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
        const lock = (yield* routesFor("example.com"))[0];
        assert.strictEqual(at(lock, "handle", 1, "status_code"), 403);
        const redirect = yield* servedRoute("example.com");
        assert.deepStrictEqual(at(redirect, "handle", 1, "headers"), {
          Location: ["https://app.example.com{http.request.uri}"],
        });
        const subroute = at(yield* servedRoute("app.example.com"), "handle", 0, "routes");
        const dials = [api, web].map(({ unit }) => [{ dial: `${unit.bridgeIp}:8080` }]);
        assert.deepStrictEqual(
          [at(subroute, 0, "handle", 2, "upstreams"), at(subroute, 1, "handle", 1, "upstreams")],
          dials,
        );
        yield* units.removePort(scene.admin, api.unit.id, api.port.id);
        const after = yield* caddySync.reconcileNow;
        const final = yield* gatewayRevision;
        assert.strictEqual(after.appliedRevision, final);
        const app3 = yield* servedRoute("app.example.com");
        assert.deepStrictEqual(at(app3, "handle", 1, "upstreams"), [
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
    );

    it.effect(
      "tells a referring domain its route went, with its port or its unit, at a new route revision",
      onGateway(function* (scene) {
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
    );

    it.effect(
      "refuses routes to a unit the caller may not change, or of another organisation",
      onGateway(function* (scene) {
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
    );
  });
});
