import { Access, type Ids } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { Organisations } from "#access/Organisations.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { refusal } from "#access/TestAccess.ts";
import { CaddySync } from "#gateway/CaddySync.ts";
import * as FakeCaddy from "#gateway/FakeCaddy.ts";
import * as FakeCloudflareDns from "#gateway/FakeCloudflareDns.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import { DnsRecords } from "./DnsRecords.ts";
import { Domains } from "./Domains.ts";
import { Integrations } from "./Integrations.ts";
import { Projects } from "./Projects.ts";
import * as TestCatalog from "./TestCatalog.ts";
import { NODE_IP } from "./TestCatalog.ts";
import { Units } from "./Units.ts";

const TOKEN = "cf-token-0123456789abcdef";
const EDGE_IP = "173.245.48.10";

interface Dns {
  readonly records: Map<string, ReadonlyArray<string>>;
  readonly txt: TestCatalog.TxtRecords;
  readonly failing: Set<string>;
  readonly hanging: Set<string>;
}

interface Scene extends TestCatalog.World, Dns {}

const stack = (
  directory: string,
  dns: Dns,
  cloudflare: FakeCloudflareDns.FakeCloudflareDnsOptions,
) =>
  TestCatalog.gateway({
    adminSocket: "/run/alloco/gateway/admin.sock",
    panelPort: 4100,
    records: dns.records,
    txt: dns.txt,
    failing: dns.failing,
    hanging: dns.hanging,
  }).pipe(Layer.provideMerge(TestCatalog.zone(directory, {}, cloudflare)));

/** A bootstrapped node with the gateway wired to a fake Caddy, which has taken its boot push. */
const onGateway = Effect.fn("DomainVerificationTest.onGateway")(function* <A, E, R>(
  test: (scene: Scene) => Effect.Effect<A, E, R>,
  cloudflare: FakeCloudflareDns.FakeCloudflareDnsOptions = {},
) {
  const directory = yield* TestStore.dataDir;
  const dns: Dns = { records: new Map(), txt: new Map(), failing: new Set(), hanging: new Set() };
  return yield* Effect.gen(function* () {
    const world = yield* TestAccess.bootstrapped;
    yield* (yield* FakeCaddy.FakeCaddyControl).nextAttempt;
    return yield* test({ ...world, ...dns });
  }).pipe(TestStore.boot(stack(directory, dns, cloudflare)));
});

/** A unit with one HTTP port, in a new project of `org`. */
const httpUnit = Effect.fn("DomainVerificationTest.httpUnit")(function* (
  scene: Scene,
  org: Ids.OrgId,
  name = "web",
) {
  const projects = yield* Projects;
  const units = yield* Units;
  const project = yield* projects.create(scene.admin, org, { name: `${name}-project` });
  const unit = yield* units.create(scene.admin, project.id, { name, kind: "app" });
  const port = yield* units.addPort(scene.admin, unit.id, {
    containerPort: 8080,
    protocol: "tcp",
    http: true,
  });
  return { unit, port };
});
type Target = Effect.Success<ReturnType<typeof httpUnit>>;

const otherOrg = (scene: Scene, name: string) =>
  Effect.flatMap(Organisations, (organisations) =>
    organisations.create(scene.admin, { name, budget: TestAccess.BUDGET }),
  );

const claim = Effect.fn("DomainVerificationTest.claim")(function* (
  scene: Scene,
  target: Target,
  hostname: string,
  more: { readonly dnsIntegrationId?: Ids.IntegrationId; readonly originLock?: boolean } = {},
) {
  const { domain } = yield* (yield* Domains).claim(scene.admin, target.unit.id, {
    portId: target.port.id,
    hostname,
    ...more,
  });
  return TestCatalog.asHttp(domain);
});

/** The claim as the node now reports it. */
const reread = Effect.fn("DomainVerificationTest.reread")(function* (
  scene: Scene,
  target: Target,
  id: Ids.DomainClaimId,
) {
  const listed = yield* (yield* Domains).list(scene.admin, target.unit.id);
  const found = Arr.findFirst(listed.value, (domain) => domain.id === id);
  return found._tag === "Some" ? TestCatalog.asHttp(found.value) : assert.fail(`${id} is gone`);
});

/** Retries the claim as a person would, returning what the node answers. */
const retried = Effect.fn("DomainVerificationTest.retried")(function* (
  scene: Scene,
  target: Target,
  id: Ids.DomainClaimId,
) {
  const domain = yield* (yield* Domains).retry(scene.admin, target.unit.id, id);
  return TestCatalog.asHttp(domain);
});

/** Checks the claim's DNS and returns it as it stands afterwards. */
const checked = Effect.fn("DomainVerificationTest.checked")(function* (
  scene: Scene,
  target: Target,
  id: Ids.DomainClaimId,
) {
  yield* (yield* Domains).checkDns(id);
  return yield* reread(scene, target, id);
});

const point = (scene: Scene, hostname: string, addresses: ReadonlyArray<string> = [NODE_IP]) =>
  scene.records.set(hostname, addresses);

const cloudflare = (scene: Scene, org: Ids.OrgId, address: string, token = TOKEN) =>
  Effect.flatMap(Integrations, (integrations) =>
    integrations.create(scene.admin, org, {
      name: `Cloudflare ${address}`,
      kind: "cloudflare",
      address,
      credential: Redacted.make(token),
    }),
  );

/** What Cloudflare last said of the integration's zone, and when. */
const zoneStatusOf = (id: Ids.IntegrationId) =>
  Effect.map(
    TestAccess.select`SELECT zone_status, zone_status_at FROM integration WHERE id = ${id}`,
    (rows) => rows[0] ?? [],
  );

const history = (verb: string) =>
  TestAccess.select`
    SELECT actor, organisation_id, unit_id, detail_json FROM history_entry WHERE verb = ${verb}
    ORDER BY id
  `;

const checkOf = (
  domain: { readonly lastCheck: Effect.Success<ReturnType<typeof reread>>["lastCheck"] },
  name: "address" | "txt" | "zone_txt" | "cloudflare",
) => {
  const found = domain.lastCheck?.checks.find((check) => check.check === name);
  return found ?? assert.fail(`the last check holds no ${name} entry`);
};

/** Approves `hostnames` for `org`, every name beneath `example.com` unless told otherwise. */
const approve = Effect.fn("DomainVerificationTest.approve")(function* (
  scene: Scene,
  org: Ids.OrgId,
  hostnames: ReadonlyArray<string> = ["*.example.com"],
) {
  const domains = yield* Domains;
  const { value } = yield* domains.orgVerification(scene.admin, org);
  return yield* domains.setOrgVerification(scene.admin, org, {
    revision: value.revision,
    approvedDomains: hostnames,
  });
});

/** An organisation that proved `example.com` by serving `home.example.com` with its record at the apex. */
const provenOwner = Effect.fn("DomainVerificationTest.provenOwner")(function* (scene: Scene) {
  const target = yield* httpUnit(scene, scene.org, "owner");
  const home = yield* claim(scene, target, "home.example.com");
  const record = home.verification.zoneRecord ?? assert.fail("example.com is a zone");
  scene.txt.set(record.name, [[record.value]]);
  point(scene, "home.example.com");
  const served = yield* checked(scene, target, home.id);
  assert.strictEqual(served.acmeState, "active");
  return { target, home: served, record };
});

/** A unit with one TCP port published on host port 30000, in a new project of `org`. */
const gameUnit = Effect.fn("DomainVerificationTest.gameUnit")(function* (
  scene: Scene,
  org: Ids.OrgId,
) {
  const projects = yield* Projects;
  const units = yield* Units;
  yield* (yield* Organisations).addPortRange(scene.admin, org, {
    fromPort: 30_000,
    toPort: 30_100,
  });
  const project = yield* projects.create(scene.admin, org, { name: "game-project" });
  const unit = yield* units.create(scene.admin, project.id, { name: "lobby", kind: "app" });
  const port = yield* units.addPort(scene.admin, unit.id, {
    containerPort: 25_565,
    protocol: "tcp",
    hostPort: 30_000,
  });
  return { unit, port };
});

const isDirect = <D extends { readonly kind: "http" | "direct" }>(
  domain: D,
): domain is Extract<D, { readonly kind: "direct" }> => domain.kind === "direct";

const asDirect = <D extends { readonly kind: "http" | "direct"; readonly hostname: string }>(
  domain: D,
): Extract<D, { readonly kind: "direct" }> =>
  isDirect(domain) ? domain : assert.fail(`${domain.hostname} is an http domain`);

/** Claims `hostname` for the game unit's published port through `integration`. */
const direct = Effect.fn("DomainVerificationTest.direct")(function* (
  scene: Scene,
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

/** The unit's domains as the node now reports them, `direct` ones with where their records stand. */
const domainsOf = Effect.fn("DomainVerificationTest.domainsOf")(function* (
  scene: Scene,
  target: Target,
) {
  const listed = yield* (yield* Domains).list(scene.admin, target.unit.id);
  return Arr.map(listed.value, (domain) =>
    domain.kind === "direct"
      ? `${domain.hostname} ${domain.dns.state}: ${domain.dns.detail ?? "-"}`
      : `${domain.hostname} ${domain.acmeState}`,
  );
});

/** What alloco keeps at Cloudflare, as `TYPE name content` lines. */
const published = Effect.gen(function* () {
  yield* (yield* DnsRecords).reconcile;
  const records = yield* (yield* FakeCloudflareDns.FakeCloudflareDnsControl).records;
  return Arr.map(records, (record) => `${record.type} ${record.name} ${record.content}`);
});

const UNANSWERED =
  "Another organisation's Cloudflare integration names example.com, and Cloudflare has not said whether it holds it now. alloco asks again within a minute; a proof of the claim's own, such as its TXT record, waits for no such answer.";

const NOT_ACTIVE =
  "Cloudflare holds example.com as pending, not active. Finish the zone's setup at Cloudflare: until the zone is active this domain holds no name and alloco writes no record. alloco asks again every minute.";

layer(TestStore.platform, { buildPerTest: true })("catalog domain verification", (it) => {
  describe("catalog/Domains direct claims", () => {
    it.effect("holds no name and writes no record through a zone Cloudflare has only pending", () =>
      onGateway(
        (scene) =>
          Effect.gen(function* () {
            const squatter = yield* otherOrg(scene, "squatter");
            // Anyone may add any name to a Cloudflare account, and mint a token that reads it.
            const theirs = yield* cloudflare(scene, squatter.id, "example.com");
            const game = yield* gameUnit(scene, squatter.id);
            const squat = yield* direct(scene, game, "app.example.com", theirs.id);
            assert.deepStrictEqual(squat.dns, { state: "failed", detail: NOT_ACTIVE });
            const written = yield* published;
            assert.deepStrictEqual(written, []);
            const still = yield* domainsOf(scene, game);
            assert.deepStrictEqual(still, [`app.example.com failed: ${NOT_ACTIVE}`]);

            // The name's owner claims it, and proves it with the claim's TXT record.
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "app.example.com");
            TestCatalog.pointHere(scene, claimed);
            const served = yield* checked(scene, target, claimed.id);
            assert.strictEqual(served.acmeState, "active");
            assert.strictEqual(served.verification.method, "txt");
            const left = yield* domainsOf(scene, game);
            assert.deepStrictEqual(left, [], "a verified claim drops the one that only waited");
            const again = yield* refusal(direct(scene, game, "app.example.com", theirs.id));
            assert.strictEqual(again, "Conflict");
          }),
        { zones: [{ name: "example.com", status: "pending" }] },
      ),
    );

    it.effect("takes no name in a zone another organisation proved", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const owner = yield* provenOwner(scene);
          const rival = yield* otherOrg(scene, "rival");
          // Cloudflare calls the rival's zone active: only the proof on record says otherwise.
          const theirs = yield* cloudflare(scene, rival.id, "example.com");
          const game = yield* gameUnit(scene, rival.id);
          const refused = yield* Effect.flip(direct(scene, game, "app.example.com", theirs.id));
          assert.strictEqual(refused._tag, "Conflict");
          assert.include(
            refused._tag === "Conflict" ? refused.detail : "",
            "Another organisation has proven example.com.",
          );
          const claimed = yield* claim(scene, owner.target, "app.example.com");
          point(scene, "app.example.com");
          const served = yield* checked(scene, owner.target, claimed.id);
          assert.strictEqual(served.verification.method, "zone");
        }),
      ),
    );

    it.effect(
      "stands in the way of neither a node admin's word nor the panel's hostname while it waits",
      () =>
        onGateway(
          (scene) =>
            Effect.gen(function* () {
              const domains = yield* Domains;
              const squatter = yield* otherOrg(scene, "squatter");
              const theirs = yield* cloudflare(scene, squatter.id, "example.com");
              const game = yield* gameUnit(scene, squatter.id);
              yield* direct(scene, game, "app.example.com", theirs.id);
              yield* direct(scene, game, "panel.example.com", theirs.id);

              const target = yield* httpUnit(scene, scene.org);
              const claimed = yield* claim(scene, target, "app.example.com");
              const verified = yield* domains
                .verify(scene.admin, target.unit.id, claimed.id)
                .pipe(Effect.map(TestCatalog.asHttp));
              assert.strictEqual(verified.verification.method, "manual");
              yield* domains.setPanelHostname(scene.admin, { hostname: "panel.example.com" });
              const left = yield* domainsOf(scene, game);
              assert.deepStrictEqual(left, []);
            }),
          { zones: [{ name: "example.com", status: "pending" }] },
        ),
    );

    it.effect(
      "waits while Cloudflare cannot be asked, and keeps what it holds once the zone was active",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
            const integration = yield* cloudflare(scene, scene.org, "example.com");
            const game = yield* gameUnit(scene, scene.org);
            yield* control.down(true);
            const waiting = yield* direct(scene, game, "play.example.com", integration.id);
            assert.strictEqual(waiting.dns.state, "failed");
            assert.strictEqual(
              waiting.dns.detail,
              "Cloudflare could not be asked about example.com: connection refused. Until Cloudflare calls the zone active this domain holds no name and alloco writes no record. alloco asks again every minute.",
            );
            yield* control.down(false);
            const unwritten = yield* published;
            assert.deepStrictEqual(unwritten, [], "a pass writes nothing for a claim that waits");

            yield* domains.checkWaiting;
            const held = yield* domainsOf(scene, game);
            assert.deepStrictEqual(held, ["play.example.com pending: -"]);
            const written = yield* published;
            assert.deepStrictEqual(written, [`A play.example.com ${NODE_IP}`]);
            const stored = yield* zoneStatusOf(integration.id);
            assert.strictEqual(stored[0], "active");

            // The zone leaving Cloudflare later takes nothing from a claim that proved itself.
            yield* control.zone("example.com", "moved");
            yield* domains.checkWaiting;
            const rival = yield* otherOrg(scene, "rival");
            const target = yield* httpUnit(scene, rival.id);
            const refused = yield* refusal(claim(scene, target, "play.example.com"));
            assert.strictEqual(refused, "Conflict");
            const kept = yield* domainsOf(scene, game);
            assert.deepStrictEqual(kept, ["play.example.com synced: -"]);
          }),
        ),
    );

    it.effect("asks Cloudflare at once on retry, and drops the claims that only waited", () =>
      onGateway(
        (scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
            const integration = yield* cloudflare(scene, scene.org, "example.com");
            const game = yield* gameUnit(scene, scene.org);
            const waiting = yield* direct(scene, game, "play.example.com", integration.id);
            assert.strictEqual(waiting.dns.detail, NOT_ACTIVE);
            const rival = yield* otherOrg(scene, "rival");
            const target = yield* httpUnit(scene, rival.id);
            yield* claim(scene, target, "play.example.com");

            const same = yield* domains.retry(scene.admin, game.unit.id, waiting.id);
            assert.deepStrictEqual(asDirect(same).dns, { state: "failed", detail: NOT_ACTIVE });

            // The owner delegates the name to Cloudflare.
            yield* control.zone("example.com", "active");
            const held = yield* domains.retry(scene.admin, game.unit.id, waiting.id);
            assert.deepStrictEqual(asDirect(held).dns, { state: "pending", detail: null });
            const dropped = yield* domainsOf(scene, target);
            assert.deepStrictEqual(dropped, [], "the name is held: a claim that only waited goes");
            const written = yield* published;
            assert.deepStrictEqual(written, [`A play.example.com ${NODE_IP}`]);
          }),
        { zones: [{ name: "example.com", status: "pending" }] },
      ),
    );

    it.effect(
      "has a claim made before zones were asked about wait, with its records, until its zone is seen active",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
            const commits = yield* CommitCoordinator;
            const integration = yield* cloudflare(scene, scene.org, "example.com");
            const game = yield* gameUnit(scene, scene.org);
            yield* direct(scene, game, "play.example.com", integration.id);
            const record = `A play.example.com ${NODE_IP}`;
            const written = yield* published;
            assert.deepStrictEqual(written, [record]);
            // As every `direct` claim stands once migration 5 has run: nothing says its zone was active.
            const forget = commits.commit(
              SqlClient.SqlClient.use((sql) =>
                Effect.as(sql`UPDATE domain_claim SET held_at = NULL WHERE kind = 'direct'`, {
                  result: undefined,
                }),
              ),
            );

            yield* forget;
            const kept = yield* published;
            assert.deepStrictEqual(kept, [record], "a pass retires nothing of a claim that waits");
            yield* domains.checkWaiting;
            const held = yield* domainsOf(scene, game);
            assert.deepStrictEqual(held, ["play.example.com synced: -"]);
            const rival = yield* otherOrg(scene, "rival");
            const target = yield* httpUnit(scene, rival.id);
            const refused = yield* refusal(claim(scene, target, "play.example.com"));
            assert.strictEqual(refused, "Conflict", "seen active, it holds its name again");

            // One whose zone is not active holds nothing, however long it has been there.
            yield* forget;
            yield* control.zone("example.com", "pending");
            yield* domains.checkWaiting;
            const waiting = yield* domainsOf(scene, game);
            assert.deepStrictEqual(waiting, [`play.example.com failed: ${NOT_ACTIVE}`]);
            const claimed = yield* claim(scene, target, "play.example.com");
            TestCatalog.pointHere(scene, claimed);
            const served = yield* checked(scene, target, claimed.id);
            assert.strictEqual(served.acmeState, "active");
            const left = yield* domainsOf(scene, game);
            assert.deepStrictEqual(left, []);
            const retired = yield* published;
            assert.deepStrictEqual(retired, [], "its records go with it");
          }),
        ),
    );
  });

  describe("catalog/Domains retry", () => {
    it.effect("checks DNS before answering, and answers with what it found", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const target = yield* httpUnit(scene, scene.org);
          const claimed = yield* claim(scene, target, "play.example.com");
          const waiting = yield* retried(scene, target, claimed.id);
          assert.strictEqual(waiting.acmeState, "waiting_for_dns");
          assert.strictEqual(checkOf(waiting, "address").status, "missing");
          assert.strictEqual(
            waiting.lastCheck?.summary,
            "play.example.com has no A or AAAA record yet. The TXT record _alloco-verify.play.example.com is not published. The TXT record _alloco-verify.example.com is not published.",
          );

          TestCatalog.pointHere(scene, claimed);
          const served = yield* retried(scene, target, claimed.id);
          assert.strictEqual(served.acmeState, "active");
          assert.strictEqual(served.verification.method, "txt");
          assert.strictEqual(
            served.lastCheck?.summary,
            "DNS points at this node; verified by its TXT record.",
          );
        }),
      ),
    );
  });

  describe("catalog/Domains last check", () => {
    it.effect("tells a missing TXT record from a wrong one, and names every stale address", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const target = yield* httpUnit(scene, scene.org);
          const claimed = yield* claim(scene, target, "play.example.com");
          const { verification } = claimed;

          const nothing = yield* checked(scene, target, claimed.id);
          const missing = checkOf(nothing, "txt");
          assert.deepStrictEqual(
            { status: missing.status, name: missing.name, expected: missing.expected },
            { status: "missing", name: verification.name, expected: [verification.value] },
          );
          assert.deepStrictEqual(missing.resolver, {
            kind: "recursive",
            server: "1.1.1.1",
            name: null,
            zone: null,
            reason: `no zone was found for ${verification.name}`,
          });

          scene.txt.set(verification.name, [["alloco-verify=", "someone-else"], ["v=spf1 -all"]]);
          point(scene, "play.example.com", [NODE_IP, "198.51.100.9", "2001:db8::1"]);
          const wrong = yield* checked(scene, target, claimed.id);
          assert.strictEqual(wrong.acmeState, "waiting_for_dns");
          const txt = checkOf(wrong, "txt");
          assert.strictEqual(txt.status, "wrong_value");
          assert.deepStrictEqual(txt.found, [
            { type: "TXT", value: "alloco-verify=someone-else", matches: false },
            { type: "TXT", value: "v=spf1 -all", matches: false },
          ]);
          const address = checkOf(wrong, "address");
          assert.strictEqual(address.status, "points_elsewhere");
          assert.deepStrictEqual(address.expected, [NODE_IP]);
          assert.deepStrictEqual(address.found, [
            { type: "A", value: NODE_IP, matches: true },
            { type: "A", value: "198.51.100.9", matches: false },
            { type: "AAAA", value: "2001:db8::1", matches: false },
          ]);
          assert.include(
            wrong.lastCheck?.summary,
            "play.example.com has records pointing elsewhere: A 198.51.100.9, AAAA 2001:db8::1.",
          );
          assert.include(
            wrong.lastCheck?.summary,
            `The TXT record ${verification.name} is published with another value.`,
          );
        }),
      ),
    );

    it.effect(
      "says a resolver could not be asked, and keeps an active claim's warning as it was",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "play.example.com");
            scene.failing.add("play.example.com");
            const failed = yield* checked(scene, target, claimed.id);
            const address = checkOf(failed, "address");
            assert.strictEqual(address.status, "lookup_failed");
            assert.include(address.error, "ESERVFAIL");
            assert.deepStrictEqual(address.found, []);
            assert.include(
              failed.lastCheck?.summary,
              "DNS could not be asked about play.example.com",
            );

            scene.failing.clear();
            TestCatalog.pointHere(scene, claimed);
            const claimedState = yield* domains.checkDns(claimed.id);
            assert.strictEqual(claimedState, "active");
            scene.failing.add("play.example.com");
            const blind = yield* checked(scene, target, claimed.id);
            assert.isNull(blind.dnsWarning, "an unanswered question is not a moved record");
            assert.strictEqual(checkOf(blind, "address").status, "lookup_failed");
          }),
        ),
    );

    it.effect(
      "stores a check only when it finds something new, and still says when it last ran",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "play.example.com");
            const first = yield* checked(scene, target, claimed.id);
            const stored = yield* TestAccess.select`
            SELECT last_check_json, updated_at FROM domain_claim WHERE id = ${claimed.id}
          `;
            yield* TestClock.adjust("10 minutes");
            const second = yield* checked(scene, target, claimed.id);
            const kept = yield* TestAccess.select`
              SELECT last_check_json, updated_at FROM domain_claim WHERE id = ${claimed.id}
            `;
            assert.deepStrictEqual(kept, stored);
            const ran = (domain: typeof first) =>
              domain.lastCheck === null ? 0 : DateTime.toEpochMillis(domain.lastCheck.checkedAt);
            assert.strictEqual(ran(second) - ran(first), 600_000);
            assert.deepStrictEqual(second.lastCheck?.checks, first.lastCheck?.checks);
          }),
        ),
    );

    it.effect(
      "reads a check stored before checks said why a resolver was asked or what they left out",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "play.example.com");
            const older = `{"checkedAt":"2026-01-01T00:00:00.000Z","summary":"play.example.com has no A or AAAA record yet.","checks":[{"check":"address","status":"missing","name":"play.example.com","expected":["${NODE_IP}"],"found":[],"resolver":{"kind":"recursive","server":"1.1.1.1","name":null,"zone":null},"error":null}],"warnings":[]}`;
            yield* (yield* CommitCoordinator).commit(
              SqlClient.SqlClient.use((sql) =>
                Effect.as(
                  sql`UPDATE domain_claim SET last_check_json = ${older} WHERE id = ${claimed.id}`,
                  { result: undefined },
                ),
              ),
            );
            const read = yield* reread(scene, target, claimed.id);
            const [check] = read.lastCheck?.checks ?? [];
            assert.strictEqual(check?.omitted, 0);
            assert.deepStrictEqual(check?.resolver, {
              kind: "recursive",
              server: "1.1.1.1",
              name: null,
              zone: null,
              reason: null,
            });
          }),
        ),
    );
  });

  describe("catalog/Domains slow lookups", () => {
    /** A check of `id` with the clock run past everything it could wait for. */
    const waitedOut = Effect.fn("DomainVerificationTest.waitedOut")(function* (
      id: Ids.DomainClaimId,
    ) {
      const check = yield* Effect.forkChild((yield* Domains).checkDns(id));
      yield* TestClock.adjust("2 minutes");
      return yield* Fiber.join(check);
    });

    /** Four resolvers to wait out: a name nobody answers about costs each of them a timeout. */
    const patient = (scene: Scene) =>
      Effect.flatMap(Domains, (domains) =>
        domains.updateSettings(scene.admin, {
          revision: 1,
          dnsResolvers: ["1.1.1.1", "8.8.8.8", "9.9.9.9", "149.112.112.112"],
        }),
      );

    it.effect("serves a claim whose own records check out, however slow its zone's apex is", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          yield* patient(scene);
          const target = yield* httpUnit(scene, scene.org);
          const claimed = yield* claim(scene, target, "play.example.com");
          yield* TestClock.adjust("2 seconds");
          TestCatalog.pointHere(scene, claimed);
          scene.hanging.add("_alloco-verify.example.com");

          const state = yield* waitedOut(claimed.id);
          assert.strictEqual(state, "active", "the apex's record was never needed");
          const served = yield* reread(scene, target, claimed.id);
          assert.strictEqual(served.verification.method, "txt");
          assert.strictEqual(checkOf(served, "address").status, "ok");
          assert.strictEqual(checkOf(served, "txt").status, "ok");
          const apex = checkOf(served, "zone_txt");
          assert.deepStrictEqual(
            { status: apex.status, error: apex.error },
            { status: "lookup_failed", error: "no answer in 3s" },
          );
        }),
      ),
    );

    it.effect("keeps what the other lookups found when one it needs never answers", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          yield* patient(scene);
          const target = yield* httpUnit(scene, scene.org);
          const claimed = yield* claim(scene, target, "play.example.com");
          yield* TestClock.adjust("2 seconds");
          point(scene, "play.example.com");
          scene.hanging.add("_alloco-verify.example.com");

          const state = yield* waitedOut(claimed.id);
          assert.strictEqual(state, "waiting_for_dns");
          const waiting = yield* reread(scene, target, claimed.id);
          assert.strictEqual(checkOf(waiting, "address").status, "ok");
          assert.strictEqual(checkOf(waiting, "txt").status, "missing");
          const apex = checkOf(waiting, "zone_txt");
          assert.deepStrictEqual(
            { status: apex.status, error: apex.error },
            { status: "lookup_failed", error: "no answer in 8s" },
          );
          assert.strictEqual(
            waiting.lastCheck?.summary,
            "The TXT record _alloco-verify.play.example.com is not published. DNS could not be asked about _alloco-verify.example.com: no answer in 8s.",
          );

          // Every lookup that never answers still leaves the check answering in bounded time.
          scene.hanging.add("play.example.com").add("_alloco-verify.play.example.com");
          const blind = yield* waitedOut(claimed.id);
          assert.strictEqual(blind, "waiting_for_dns");
          const nothing = yield* reread(scene, target, claimed.id);
          assert.deepStrictEqual(
            Arr.map(nothing.lastCheck?.checks ?? [], (check) => [check.check, check.error]),
            [
              ["address", "no answer in 8s"],
              ["txt", "no answer in 8s"],
              ["zone_txt", "no answer in 4s"],
            ],
            "each lookup has its own share of the check's 20 seconds",
          );
        }),
      ),
    );
  });

  describe("catalog/Domains proof", () => {
    it.effect("leaves a verified claim alone once its TXT record is deleted", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const target = yield* httpUnit(scene, scene.org);
          const claimed = yield* claim(scene, target, "kept.example.com");
          TestCatalog.pointHere(scene, claimed);
          const state = yield* domains.checkDns(claimed.id);
          assert.strictEqual(state, "active");
          scene.txt.delete(claimed.verification.name);
          const warned = yield* domains.checkServed;
          assert.strictEqual(warned, 0);
          const kept = yield* reread(scene, target, claimed.id);
          assert.isNull(kept.dnsWarning);
          assert.deepStrictEqual(
            Arr.map(kept.lastCheck?.checks ?? [], (check) => check.check),
            ["address"],
            "a verified claim's ownership is not asked for again",
          );
        }),
      ),
    );

    it.effect(
      "takes the organisation's own active Cloudflare zone as proof, with no TXT record",
      () =>
        onGateway(
          (scene) =>
            Effect.gen(function* () {
              const integration = yield* cloudflare(scene, scene.org, "example.com");
              const target = yield* httpUnit(scene, scene.org);
              const attached = yield* claim(scene, target, "a.example.com", {
                dnsIntegrationId: integration.id,
              });
              const loose = yield* claim(scene, target, "b.example.com");
              point(scene, "a.example.com");
              point(scene, "b.example.com");
              for (const claimed of [attached, loose]) {
                const served = yield* checked(scene, target, claimed.id);
                assert.strictEqual(served.acmeState, "active");
                assert.deepStrictEqual(
                  { method: served.verification.method, zone: served.verification.zone },
                  { method: "cloudflare", zone: "example.com" },
                );
              }
            }),
          { zones: [{ name: "example.com", tokens: [TOKEN] }] },
        ),
    );

    it.effect(
      "takes no zone Cloudflare holds as pending, cannot find, or cannot be asked about",
      () =>
        onGateway(
          (scene) =>
            Effect.gen(function* () {
              const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
              yield* cloudflare(scene, scene.org, "example.com");
              const target = yield* httpUnit(scene, scene.org);
              const claimed = yield* claim(scene, target, "a.example.com");
              point(scene, "a.example.com");

              const added = yield* checked(scene, target, claimed.id);
              assert.strictEqual(added.acmeState, "waiting_for_dns");
              const zone = checkOf(added, "cloudflare");
              assert.strictEqual(zone.status, "wrong_value");
              assert.deepStrictEqual(zone.found, [
                { type: "zone", value: "pending", matches: false },
              ]);
              assert.include(
                added.lastCheck?.summary,
                "Cloudflare holds example.com as pending, not active.",
              );

              yield* control.failNext("findZone", { status: 404 });
              const hidden = yield* checked(scene, target, claimed.id);
              assert.strictEqual(hidden.acmeState, "waiting_for_dns");
              assert.strictEqual(checkOf(hidden, "cloudflare").status, "missing");

              yield* control.down(true);
              const unreachable = yield* checked(scene, target, claimed.id);
              assert.strictEqual(unreachable.acmeState, "waiting_for_dns");
              assert.strictEqual(checkOf(unreachable, "cloudflare").status, "lookup_failed");

              TestCatalog.pointHere(scene, claimed);
              const proved = yield* checked(scene, target, claimed.id);
              assert.strictEqual(proved.acmeState, "active", "its TXT record still proves it");
              assert.strictEqual(proved.verification.method, "txt");
            }),
          { zones: [{ name: "example.com", tokens: [TOKEN], status: "pending" }] },
        ),
    );

    describe("while Cloudflare is being asked", () => {
      const OTHER_TOKEN = "cf-token-fedcba9876543210";
      const ZONES = {
        zones: [
          { name: "example.com", tokens: [TOKEN, OTHER_TOKEN] },
          { name: "example.org", tokens: [TOKEN] },
        ],
      };

      /**
       * A claim Cloudflare's answer would prove, checked once more with `change` made after the
       * question left and before the answer came.
       */
      const changedInFlight = Effect.fn("DomainVerificationTest.changedInFlight")(function* <E>(
        scene: Scene,
        change: (held: {
          readonly integration: Effect.Success<ReturnType<typeof cloudflare>>;
          readonly target: Target;
        }) => Effect.Effect<unknown, E>,
      ) {
        const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
        const integration = yield* cloudflare(scene, scene.org, "example.com");
        const target = yield* httpUnit(scene, scene.org);
        const claimed = yield* claim(scene, target, "a.example.com");
        yield* TestClock.adjust("2 seconds");
        const before = yield* checked(scene, target, claimed.id);
        assert.strictEqual(checkOf(before, "cloudflare").status, "ok");
        point(scene, "a.example.com");
        yield* control.before("findZone", Effect.orDie(change({ integration, target })));
        const state = yield* (yield* Domains).checkDns(claimed.id);
        return { state, target, claimed, integration };
      });

      it.effect("discards its answer once the integration it came through is deleted", () =>
        onGateway(
          (scene) =>
            Effect.gen(function* () {
              const integrations = yield* Integrations;
              const { state, target, claimed } = yield* changedInFlight(scene, ({ integration }) =>
                integrations.delete(scene.admin, scene.org, integration.id),
              );
              assert.strictEqual(state, "waiting_for_dns");
              const waiting = yield* reread(scene, target, claimed.id);
              assert.isNull(waiting.verification.verifiedAt);
              assert.include(waiting.lastCheck?.summary, "changed while it was being checked");
              const again = yield* checked(scene, target, claimed.id);
              assert.strictEqual(again.acmeState, "waiting_for_dns", "nothing proves it any more");
            }),
          ZONES,
        ),
      );

      it.effect("discards its answer once the integration's token is replaced", () =>
        onGateway(
          (scene) =>
            Effect.gen(function* () {
              const integrations = yield* Integrations;
              const { state, target, claimed } = yield* changedInFlight(scene, ({ integration }) =>
                integrations.update(scene.admin, scene.org, integration.id, {
                  revision: integration.revision,
                  credential: Redacted.make(OTHER_TOKEN),
                }),
              );
              assert.strictEqual(state, "waiting_for_dns", "the old token's answer proves nothing");
              const again = yield* checked(scene, target, claimed.id);
              assert.strictEqual(again.acmeState, "active", "the new token is asked in its turn");
              assert.strictEqual(again.verification.method, "cloudflare");
            }),
          ZONES,
        ),
      );

      it.effect("discards its answer once the integration is moved to another zone", () =>
        onGateway(
          (scene) =>
            Effect.gen(function* () {
              const integrations = yield* Integrations;
              const { state, target, claimed } = yield* changedInFlight(scene, ({ integration }) =>
                integrations.update(scene.admin, scene.org, integration.id, {
                  revision: integration.revision,
                  address: "example.org",
                }),
              );
              assert.strictEqual(state, "waiting_for_dns");
              const again = yield* checked(scene, target, claimed.id);
              assert.strictEqual(again.acmeState, "waiting_for_dns");
            }),
          ZONES,
        ),
      );

      it.effect("discards its answer once the claim is another organisation's", () =>
        onGateway(
          (scene) =>
            Effect.gen(function* () {
              const commits = yield* CommitCoordinator;
              const rival = yield* otherOrg(scene, "rival");
              const destination = yield* TestAccess.project(rival.id, "destination");
              const { state, target, claimed } = yield* changedInFlight(scene, ({ target }) =>
                commits.commit(
                  SqlClient.SqlClient.use((sql) =>
                    Effect.as(
                      sql`UPDATE unit SET project_id = ${destination} WHERE id = ${target.unit.id}`,
                      { result: undefined },
                    ),
                  ),
                ),
              );
              assert.strictEqual(state, "waiting_for_dns", "the zone is not its new owner's");
              const waiting = yield* reread(scene, target, claimed.id);
              assert.isNull(waiting.verification.verifiedAt);
            }),
          ZONES,
        ),
      );
    });

    it.effect("gives another organisation's Cloudflare zone to nobody else", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const rival = yield* otherOrg(scene, "rival");
          yield* cloudflare(scene, rival.id, "example.com");
          const target = yield* httpUnit(scene, scene.org);
          const claimed = yield* claim(scene, target, "a.example.com");
          point(scene, "a.example.com");
          const waiting = yield* checked(scene, target, claimed.id);
          assert.strictEqual(waiting.acmeState, "waiting_for_dns");
          assert.notInclude(
            Arr.map(waiting.lastCheck?.checks ?? [], (check) => check.check),
            "cloudflare",
            "another organisation's token is never used",
          );
        }),
      ),
    );

    it.effect("approves no wildcard over a zone another organisation holds beneath it", () => {
      const RIVAL_TOKEN = "cf-token-fedcba9876543210";
      return onGateway(
        (scene) =>
          Effect.gen(function* () {
            const rival = yield* otherOrg(scene, "rival");
            yield* cloudflare(scene, rival.id, "sub.example.com", RIVAL_TOKEN);
            const own = yield* cloudflare(scene, scene.org, "example.com");
            yield* approve(scene, scene.org);
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "*.example.com", {
              dnsIntegrationId: own.id,
            });
            assert.strictEqual(claimed.acmeState, "waiting_for_dns");
            const elsewhere = yield* claim(scene, target, "play.example.com");
            assert.strictEqual(elsewhere.acmeState, "active", "names outside the rival zone go");
          }),
        {
          zones: [
            { name: "example.com", tokens: [TOKEN], status: "pending" },
            { name: "sub.example.com", tokens: [RIVAL_TOKEN] },
          ],
        },
      );
    });

    it.effect(
      "asks Cloudflare of another organisation's zone only when a claim could go without proof",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
            const rival = yield* otherOrg(scene, "rival");
            yield* cloudflare(scene, rival.id, "example.com");
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "a.example.com");
            yield* TestClock.adjust("1 hour");
            const before = yield* control.calls;
            yield* checked(scene, target, claimed.id);
            const after = yield* control.calls;
            assert.strictEqual(
              after,
              before,
              "a claim that needs its own proof asks nothing of it",
            );
          }),
        ),
    );
  });

  describe("catalog/Domains zones", () => {
    it.effect("verifies a zone once per organisation, and its other names inherit", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const { home, record } = yield* provenOwner(scene);
          assert.deepStrictEqual(
            { method: home.verification.method, zone: home.verification.zone },
            { method: "zone", zone: "example.com" },
          );
          assert.strictEqual(record.name, "_alloco-verify.example.com");
          const { value } = yield* domains.orgVerification(scene.admin, scene.org);
          assert.deepStrictEqual(
            Arr.map(value.zones, (zone) => zone.zone),
            ["example.com"],
          );
          assert.strictEqual(value.zoneRecordValue, record.value);
          const proven = yield* history("domain.zone.proven");
          assert.deepStrictEqual(proven, [
            ["system", scene.org, null, '{"zone":"example.com","hostname":"home.example.com"}'],
          ]);

          scene.txt.clear();
          const sibling = yield* httpUnit(scene, scene.org, "sibling");
          const deep = yield* claim(scene, sibling, "a.b.example.com");
          assert.deepStrictEqual(
            deep.verification.zoneRecord,
            record,
            "one record per organisation",
          );
          point(scene, "a.b.example.com");
          const inherited = yield* checked(scene, sibling, deep.id);
          assert.strictEqual(inherited.acmeState, "active");
          assert.deepStrictEqual(
            { method: inherited.verification.method, zone: inherited.verification.zone },
            { method: "zone", zone: "example.com" },
          );
        }),
      ),
    );

    it.effect("takes an apex claim's own TXT record as proof of its zone", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const target = yield* httpUnit(scene, scene.org);
          const apex = yield* claim(scene, target, "example.com");
          TestCatalog.pointHere(scene, apex);
          const served = yield* checked(scene, target, apex.id);
          assert.strictEqual(served.verification.method, "txt");

          scene.txt.clear();
          const shop = yield* claim(scene, target, "shop.example.com");
          point(scene, "shop.example.com");
          const inherited = yield* checked(scene, target, shop.id);
          assert.strictEqual(inherited.verification.method, "zone");
        }),
      ),
    );

    it.effect("never takes a public suffix for a zone", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const target = yield* httpUnit(scene, scene.org);
          const shop = yield* claim(scene, target, "shop.example.co.uk");
          const pages = yield* claim(scene, target, "blog.alice.github.io");
          assert.strictEqual(shop.verification.zoneRecord?.name, "_alloco-verify.example.co.uk");
          assert.strictEqual(pages.verification.zoneRecord?.name, "_alloco-verify.alice.github.io");
          const value = pages.verification.zoneRecord?.value ?? "";
          // Whoever may publish at a suffix's apex owns none of the names registered under it.
          scene.txt.set("_alloco-verify.co.uk", [[value]]);
          scene.txt.set("_alloco-verify.github.io", [[value]]);
          scene.txt.set("_alloco-verify.io", [[value]]);
          point(scene, "shop.example.co.uk");
          point(scene, "blog.alice.github.io");
          for (const claimed of [shop, pages]) {
            const waiting = yield* checked(scene, target, claimed.id);
            assert.strictEqual(waiting.acmeState, "waiting_for_dns");
          }
          const { value: org } = yield* (yield* Domains).orgVerification(scene.admin, scene.org);
          assert.deepStrictEqual(org.zones, []);
        }),
      ),
    );

    it.effect(
      "keeps a proven zone from another organisation's proofless claims, not its proven ones",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            yield* provenOwner(scene);
            const rival = yield* otherOrg(scene, "rival");
            yield* approve(scene, rival.id);
            const theirs = yield* httpUnit(scene, rival.id, "theirs");

            const taken = yield* refusal(
              domains.claim(scene.admin, theirs.unit.id, {
                portId: theirs.port.id,
                hostname: "home.example.com",
              }),
            );
            assert.strictEqual(taken, "Conflict", "a held name cannot even be claimed");

            const claimed = yield* claim(scene, theirs, "new.example.com");
            point(scene, "new.example.com");
            const waiting = yield* checked(scene, theirs, claimed.id);
            assert.strictEqual(waiting.acmeState, "waiting_for_dns");
            assert.include(
              waiting.lastCheck?.summary,
              "Another organisation has proven example.com. This claim needs a proof of its own.",
            );
            const manual = yield* Effect.flip(
              domains.verify(scene.admin, theirs.unit.id, claimed.id),
            );
            assert.strictEqual(manual._tag, "Conflict");

            // Its own record, live at the apex, proves this one name: the zone stays the first prover's.
            const record = claimed.verification.zoneRecord ?? assert.fail("example.com is a zone");
            scene.txt.set(record.name, [[record.value]]);
            const proved = yield* checked(scene, theirs, claimed.id);
            assert.strictEqual(proved.acmeState, "active", "a live proof of the name still counts");
            assert.strictEqual(proved.verification.method, "zone");
            const { value } = yield* domains.orgVerification(scene.admin, rival.id);
            assert.deepStrictEqual(value.zones, [], "the zone stays its first prover's");
          }),
        ),
    );

    it.effect("forgets a zone a node admin revokes, keeping what it already verified", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const { target, home } = yield* provenOwner(scene);
          scene.txt.clear();
          const unknown = yield* refusal(domains.revokeZone(scene.admin, scene.org, "example.org"));
          assert.strictEqual(unknown, "NotFound");
          yield* domains.revokeZone(scene.admin, scene.org, "example.com");
          const actor = (yield* history("domain.zone.revoked"))[0];
          assert.deepStrictEqual(actor?.slice(1), [scene.org, null, '{"zone":"example.com"}']);
          assert.match(String(actor?.[0]), /^person:/u);

          const kept = yield* checked(scene, target, home.id);
          assert.strictEqual(kept.acmeState, "active");
          const next = yield* claim(scene, target, "next.example.com");
          point(scene, "next.example.com");
          const waiting = yield* checked(scene, target, next.id);
          assert.strictEqual(waiting.acmeState, "waiting_for_dns");
        }),
      ),
    );
  });

  describe("catalog/Domains settings", () => {
    it.effect("requires proof by default", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const { value: defaults } = yield* domains.settings(scene.admin);
          assert.deepStrictEqual(defaults, { dnsResolvers: ["1.1.1.1", "8.8.8.8"], revision: 1 });
          const target = yield* httpUnit(scene, scene.org);
          const claimed = yield* claim(scene, target, "play.example.com");
          point(scene, "play.example.com");
          const claimedState = yield* domains.checkDns(claimed.id);
          assert.strictEqual(claimedState, "waiting_for_dns");
        }),
      ),
    );

    it.effect(
      "saves settings against the revision they were read at, and asks the resolvers named",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const stale = yield* Effect.flip(
              domains.updateSettings(scene.admin, { revision: 7, dnsResolvers: ["9.9.9.9"] }),
            );
            assert.deepStrictEqual(
              { tag: stale._tag, code: "code" in stale ? stale.code : null },
              { tag: "Conflict", code: "stale_revision" },
            );
            for (const unusable of ["dns.example", "0.0.0.0", "::", "224.0.0.251", "ff02::fb"]) {
              const refused = yield* Effect.flip(
                domains.updateSettings(scene.admin, { revision: 1, dnsResolvers: [unusable] }),
              );
              assert.strictEqual(refused._tag, "Invalid", unusable);
            }
            const broadcast = yield* Effect.flip(
              domains.updateSettings(scene.admin, {
                revision: 1,
                dnsResolvers: ["9.9.9.9", "255.255.255.255"],
              }),
            );
            assert.include(
              "detail" in broadcast ? broadcast.detail : "",
              "255.255.255.255 is the broadcast address",
            );

            // A resolver the node admin runs on a private network is theirs to name.
            const own = yield* domains.updateSettings(scene.admin, {
              revision: 1,
              dnsResolvers: ["10.0.0.53", "127.0.0.1"],
            });
            assert.deepStrictEqual(own.dnsResolvers, ["10.0.0.53", "127.0.0.1"]);
            yield* domains.updateSettings(scene.admin, {
              revision: own.revision,
              dnsResolvers: ["9.9.9.9", "2620:fe::fe"],
            });
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "play.example.com");
            const asked = yield* checked(scene, target, claimed.id);
            assert.strictEqual(checkOf(asked, "address").resolver?.server, "9.9.9.9");
          }),
        ),
    );
  });

  describe("catalog/Domains approved domains", () => {
    it.effect("approves domains on a node admin's word alone, and records who gave it", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const tenant = yield* otherOrg(scene, "tenant");
          const owner = yield* TestAccess.join(
            scene.admin,
            "olive",
            Access.orgScope(tenant.id),
            Access.OWNER_ROLE_ID,
          );
          const target = yield* httpUnit(scene, tenant.id);
          const claimed = yield* claim(scene, target, "play.example.com");
          const claimedState = yield* domains.checkDns(claimed.id);
          assert.strictEqual(claimedState, "waiting_for_dns");

          const refused = yield* Effect.all(
            [
              refusal(
                domains.setOrgVerification(owner.principal, tenant.id, {
                  revision: 0,
                  approvedDomains: ["example.com"],
                }),
              ),
              refusal(domains.verify(owner.principal, target.unit.id, claimed.id)),
              refusal(domains.revokeZone(owner.principal, tenant.id, "example.com")),
              refusal(
                domains.updateSettings(owner.principal, { revision: 1, dnsResolvers: ["9.9.9.9"] }),
              ),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(refused, ["Forbidden", "Forbidden", "Forbidden", "Forbidden"]);
          const seen = yield* domains.orgVerification(owner.principal, tenant.id);
          assert.deepStrictEqual(
            { approvedDomains: seen.value.approvedDomains, revision: seen.value.revision },
            { approvedDomains: [], revision: 0 },
            "the organisation reads what stands for it",
          );

          const set = yield* approve(scene, tenant.id);
          assert.deepStrictEqual(
            { approvedDomains: set.approvedDomains, revision: set.revision },
            { approvedDomains: ["*.example.com"], revision: 1 },
          );
          yield* TestClock.adjust("2 seconds");
          const served = yield* reread(scene, target, claimed.id);
          assert.strictEqual(served.acmeState, "active", "approving re-checks waiting claims");
          assert.deepStrictEqual(
            { method: served.verification.method, zone: served.verification.zone },
            { method: "org_override", zone: "*.example.com" },
            "whatever its DNS says",
          );
          const [entry] = yield* history("domain.approved.changed");
          assert.match(String(entry?.[0]), /^person:/u);
          assert.deepStrictEqual(entry?.slice(1), [
            tenant.id,
            null,
            '{"approvedDomains":"*.example.com","previousApprovedDomains":""}',
          ]);
          const [verified] = yield* history("domain.verified.approved");
          assert.deepStrictEqual(verified, [
            "system",
            tenant.id,
            target.unit.id,
            `{"domainId":"${claimed.id}","hostname":"play.example.com","approvedDomain":"*.example.com"}`,
          ]);
        }),
      ),
    );

    it.effect(
      "verifies an approved claim as it is made, by its exact name or a wildcard beneath it",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const target = yield* httpUnit(scene, scene.org);
            const set = yield* approve(scene, scene.org, [
              "Lab.Example.com",
              "*.example.org.",
              "lab.example.com",
            ]);
            assert.deepStrictEqual(set.approvedDomains, ["*.example.org", "lab.example.com"]);

            const exact = yield* claim(scene, target, "lab.example.com");
            assert.strictEqual(exact.acmeState, "active", "no TXT record, no DNS");
            assert.deepStrictEqual(
              { method: exact.verification.method, zone: exact.verification.zone },
              { method: "org_override", zone: "lab.example.com" },
            );
            const deep = yield* claim(scene, target, "a.b.example.org");
            assert.strictEqual(deep.verification.zone, "*.example.org");
            for (const hostname of ["a.lab.example.com", "example.org"]) {
              const waiting = yield* claim(scene, target, hostname);
              assert.strictEqual(waiting.acmeState, "waiting_for_dns", hostname);
              assert.isNull(waiting.verification.verifiedAt, hostname);
            }
            const filed = yield* history("domain.verified.approved");
            assert.lengthOf(filed, 2);
            assert.match(String(filed[0]?.[0]), /^person:/u, "the claimant made it");

            // Its DNS is still checked and shown.
            const looked = yield* checked(scene, target, exact.id);
            assert.strictEqual(looked.acmeState, "active");
            assert.strictEqual(checkOf(looked, "address").status, "missing");
            point(scene, "lab.example.com");
            const pointed = yield* checked(scene, target, exact.id);
            assert.strictEqual(checkOf(pointed, "address").status, "ok");

            // Removing an approval unverifies nothing.
            yield* approve(scene, scene.org, []);
            const kept = yield* reread(scene, target, exact.id);
            assert.strictEqual(kept.acmeState, "active");
            assert.strictEqual(kept.verification.method, "org_override");
            const later = yield* claim(scene, target, "new.example.org");
            assert.strictEqual(later.acmeState, "waiting_for_dns");
          }),
        ),
    );

    it.effect("says an approved claim's DNS has yet to arrive, until it has once", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const target = yield* httpUnit(scene, scene.org);
          yield* approve(scene, scene.org);
          const made = yield* claim(scene, target, "play.example.com");
          assert.strictEqual(made.acmeState, "active");
          const early = yield* checked(scene, target, made.id);
          assert.strictEqual(early.dnsWarning?.detail, "DNS does not point at this node yet.");
          const still = yield* checked(scene, target, made.id);
          assert.deepStrictEqual(still.dnsWarning, early.dnsWarning);
          point(scene, "play.example.com");
          const arrived = yield* checked(scene, target, made.id);
          assert.isNull(arrived.dnsWarning);
          point(scene, "play.example.com", ["192.0.2.111"]);
          const moved = yield* checked(scene, target, made.id);
          assert.strictEqual(moved.dnsWarning?.detail, "DNS no longer points at this node.");
        }),
      ),
    );

    it.effect(
      "verifies an approved claim as it is made inside a zone its organisation proved",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const { target } = yield* provenOwner(scene);
            yield* approve(scene, scene.org);
            const made = yield* claim(scene, target, "play.example.com");
            assert.strictEqual(made.acmeState, "active", "no DNS pointing here");
            assert.strictEqual(made.verification.method, "zone");
            const waiting = yield* claim(scene, target, "example.com");
            assert.strictEqual(
              waiting.acmeState,
              "waiting_for_dns",
              "a wildcard leaves its apex out",
            );
            const looked = yield* checked(scene, target, waiting.id);
            assert.strictEqual(looked.acmeState, "waiting_for_dns");
          }),
        ),
    );

    it.effect("says an approved claim inside its proven zone has yet to point here", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const { target } = yield* provenOwner(scene);
          yield* approve(scene, scene.org);
          const made = yield* claim(scene, target, "play.example.com");
          assert.strictEqual(made.acmeState, "active");
          assert.strictEqual(made.verification.method, "zone");
          const early = yield* checked(scene, target, made.id);
          assert.strictEqual(early.dnsWarning?.detail, "DNS does not point at this node yet.");
        }),
      ),
    );

    it.effect("remembers an approved claim pointed here through a lookup that failed", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const target = yield* httpUnit(scene, scene.org);
          yield* approve(scene, scene.org);
          const made = yield* claim(scene, target, "play.example.com");
          point(scene, "play.example.com");
          const arrived = yield* checked(scene, target, made.id);
          assert.isNull(arrived.dnsWarning);
          scene.failing.add("play.example.com");
          const blind = yield* checked(scene, target, made.id);
          assert.isNull(blind.dnsWarning);
          scene.failing.clear();
          point(scene, "play.example.com", ["192.0.2.111"]);
          const moved = yield* checked(scene, target, made.id);
          assert.strictEqual(moved.dnsWarning?.detail, "DNS no longer points at this node.");
        }),
      ),
    );

    it.effect("approves no public suffix, and saves against the revision read", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const refused = yield* Effect.all(
            [
              refusal(approve(scene, scene.org, ["co.uk"])),
              refusal(approve(scene, scene.org, ["*.co.uk"])),
              refusal(approve(scene, scene.org, ["github.io"])),
              refusal(approve(scene, scene.org, ["*.github.io"])),
              refusal(approve(scene, scene.org, ["a.*.example.com"])),
              refusal(approve(scene, scene.org, ["192.0.2.1"])),
              refusal(
                domains.setOrgVerification(scene.admin, scene.org, {
                  revision: 3,
                  approvedDomains: [],
                }),
              ),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(refused, [
            "Invalid",
            "Invalid",
            "Invalid",
            "Invalid",
            "Invalid",
            "Invalid",
            "Conflict",
          ]);
        }),
      ),
    );

    it.effect("keeps an approved claim off a name another project holds", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const rival = yield* otherOrg(scene, "rival");
          const theirs = yield* httpUnit(scene, rival.id, "theirs");
          const held = yield* claim(scene, theirs, "play.example.com");
          yield* domains.verify(scene.admin, theirs.unit.id, held.id);
          yield* approve(scene, scene.org);
          const target = yield* httpUnit(scene, scene.org);
          const taken = yield* refusal(
            domains.claim(scene.admin, target.unit.id, {
              portId: target.port.id,
              hostname: "play.example.com",
            }),
          );
          assert.strictEqual(taken, "Conflict");
        }),
      ),
    );

    it.effect(
      "stops short of a zone another organisation's Cloudflare integration holds active",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const rival = yield* otherOrg(scene, "rival");
            const theirs = yield* cloudflare(scene, rival.id, "example.com");
            const stored = yield* zoneStatusOf(theirs.id);
            assert.deepStrictEqual(stored, ["active", 0], "read when the integration was made");
            yield* approve(scene, scene.org);
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "a.example.com");
            point(scene, "a.example.com");
            const waiting = yield* checked(scene, target, claimed.id);
            assert.strictEqual(waiting.acmeState, "waiting_for_dns");
            assert.include(
              waiting.lastCheck?.summary,
              "Another organisation's Cloudflare integration holds example.com active. This claim needs a proof of its own.",
            );
          }),
        ),
    );

    it.effect("lets a zone another organisation merely added at Cloudflare stop nothing", () =>
      onGateway(
        (scene) =>
          Effect.gen(function* () {
            const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
            const rival = yield* otherOrg(scene, "rival");
            // Anyone may add any name to a Cloudflare account, and mint a token that reads it.
            const theirs = yield* cloudflare(scene, rival.id, "example.com");
            const stored = yield* zoneStatusOf(theirs.id);
            assert.deepStrictEqual(stored, ["pending", 0]);
            const target = yield* httpUnit(scene, scene.org);

            yield* approve(scene, scene.org);
            const first = yield* claim(scene, target, "a.example.com");
            assert.strictEqual(first.acmeState, "active");
            assert.strictEqual(first.verification.method, "org_override");

            // Its owner delegates the name to Cloudflare: from the next look on, the zone is theirs.
            yield* control.zone("example.com", "active");
            yield* TestClock.adjust("6 minutes");
            const third = yield* claim(scene, target, "c.example.com");
            point(scene, "c.example.com");
            const stopped = yield* checked(scene, target, third.id);
            assert.strictEqual(stopped.acmeState, "waiting_for_dns");
            const seen = yield* zoneStatusOf(theirs.id);
            assert.deepStrictEqual(seen, ["active", 360_000]);
            const kept = yield* reread(scene, target, first.id);
            assert.strictEqual(kept.acmeState, "active", "what was verified stays verified");
          }),
        { zones: [{ name: "example.com", status: "pending" }] },
      ),
    );

    it.effect("takes a minutes-old word that a zone was not active for no answer", () =>
      onGateway(
        (scene) =>
          Effect.gen(function* () {
            const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
            const rival = yield* otherOrg(scene, "rival");
            const theirs = yield* cloudflare(scene, rival.id, "example.com");
            yield* approve(scene, scene.org);
            const target = yield* httpUnit(scene, scene.org);
            // Its owner delegates the name to Cloudflare, two minutes after Cloudflare called it pending.
            yield* control.zone("example.com", "active");
            yield* TestClock.adjust("2 minutes");
            const claimed = yield* claim(scene, target, "a.example.com");
            point(scene, "a.example.com");
            const stopped = yield* checked(scene, target, claimed.id);
            assert.strictEqual(stopped.acmeState, "waiting_for_dns");
            const seen = yield* zoneStatusOf(theirs.id);
            assert.deepStrictEqual(seen, ["active", 120_000]);
          }),
        { zones: [{ name: "example.com", status: "pending" }] },
      ),
    );

    it.effect("keeps no slow answer about another's zone over one Cloudflare gave since", () =>
      onGateway(
        (scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
            const rival = yield* otherOrg(scene, "rival");
            const theirs = yield* cloudflare(scene, rival.id, "example.com");
            const game = yield* gameUnit(scene, rival.id);
            const waiting = yield* direct(scene, game, "play.example.com", theirs.id);
            yield* approve(scene, scene.org);
            const target = yield* httpUnit(scene, scene.org);
            // What Cloudflare said of the zone no longer stands when the claim is made.
            yield* TestClock.adjust("2 minutes");
            const claimed = yield* claim(scene, target, "a.example.com");
            point(scene, "a.example.com");

            // Cloudflare calls the zone pending, then its owner delegates it, and their own check
            // hears so, all before the first answer reaches alloco.
            yield* control.after(
              "findZone",
              Effect.orDie(
                Effect.gen(function* () {
                  yield* control.zone("example.com", "active");
                  yield* TestClock.adjust("1 second");
                  yield* domains.retry(scene.admin, game.unit.id, waiting.id);
                }),
              ),
            );
            const stopped = yield* checked(scene, target, claimed.id);
            assert.strictEqual(stopped.acmeState, "waiting_for_dns");
            const kept = yield* zoneStatusOf(theirs.id);
            assert.deepStrictEqual(kept, ["active", 121_000]);

            // A later "not active" is Cloudflare's word now.
            yield* control.zone("example.com", "pending");
            yield* TestClock.adjust("6 minutes");
            const served = yield* checked(scene, target, claimed.id);
            assert.strictEqual(served.acmeState, "active");
            assert.strictEqual(served.verification.method, "org_override");
            const moved = yield* zoneStatusOf(theirs.id);
            assert.deepStrictEqual(moved, ["pending", 481_000]);
          }),
        { zones: [{ name: "example.com", status: "pending" }] },
      ),
    );

    it.effect(
      "waits, rather than go without proof, while Cloudflare gives no new answer about another's zone",
      () =>
        onGateway(
          (scene) =>
            Effect.gen(function* () {
              const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
              const rival = yield* otherOrg(scene, "rival");
              const theirs = yield* cloudflare(scene, rival.id, "example.com");
              yield* approve(scene, scene.org);
              const target = yield* httpUnit(scene, scene.org);
              yield* TestClock.adjust("6 minutes");
              const claimed = yield* claim(scene, target, "a.example.com");

              // The zone may have become active since: Cloudflare's old "pending" says nothing of now.
              yield* control.failNext("findZone", { status: 503 });
              point(scene, "a.example.com");
              const blind = yield* checked(scene, target, claimed.id);
              assert.strictEqual(blind.acmeState, "waiting_for_dns");
              assert.strictEqual(
                blind.lastCheck?.summary,
                `${UNANSWERED} The TXT record _alloco-verify.a.example.com is not published. The TXT record _alloco-verify.example.com is not published.`,
              );

              // The token is another organisation's: it is not spent again at once.
              const spared = yield* control.calls;
              const soon = yield* checked(scene, target, claimed.id);
              assert.strictEqual(soon.acmeState, "waiting_for_dns");
              // A claim with a proof of its own waits for nobody's answer.
              const own = yield* claim(scene, target, "b.example.com");
              TestCatalog.pointHere(scene, own);
              const proven = yield* checked(scene, target, own.id);
              assert.strictEqual(proven.acmeState, "active");
              assert.strictEqual(proven.verification.method, "txt");
              const still = yield* control.calls;
              assert.strictEqual(still, spared);

              yield* TestClock.adjust("1 minute");
              const served = yield* checked(scene, target, claimed.id);
              assert.strictEqual(served.acmeState, "active");
              assert.strictEqual(served.verification.method, "org_override");
              const seen = yield* zoneStatusOf(theirs.id);
              assert.deepStrictEqual(seen, ["pending", 420_000]);
            }),
          { zones: [{ name: "example.com", status: "pending" }] },
        ),
    );

    it.effect(
      "asks about a few integrations a check, and goes without proof once all have answered",
      () =>
        onGateway(
          (scene) =>
            Effect.gen(function* () {
              const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
              const integrations = yield* Integrations;
              const rival = yield* otherOrg(scene, "rival");
              yield* Effect.forEach(
                [1, 2, 3, 4, 5],
                (number) =>
                  integrations.create(scene.admin, rival.id, {
                    name: `Cloudflare ${number}`,
                    kind: "cloudflare",
                    address: "example.com",
                    credential: Redacted.make(TOKEN),
                  }),
                { concurrency: 1 },
              );
              yield* approve(scene, scene.org);
              const target = yield* httpUnit(scene, scene.org);
              yield* TestClock.adjust("2 minutes");
              const claimed = yield* claim(scene, target, "a.example.com");
              point(scene, "a.example.com");

              const before = yield* control.calls;
              const waiting = yield* checked(scene, target, claimed.id);
              assert.strictEqual(waiting.acmeState, "waiting_for_dns");
              assert.include(waiting.lastCheck?.summary, UNANSWERED);
              const first = yield* control.calls;
              assert.strictEqual(first - before, 4);

              const served = yield* checked(scene, target, claimed.id);
              assert.strictEqual(served.acmeState, "active");
              const second = yield* control.calls;
              assert.strictEqual(second - first, 1, "only the one that had not answered");
            }),
          { zones: [{ name: "example.com", status: "pending" }] },
        ),
    );

    it.effect(
      "takes Cloudflare's last word on another organisation's zone, asked again once it is old",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
            const rival = yield* otherOrg(scene, "rival");
            const theirs = yield* cloudflare(scene, rival.id, "example.com");
            yield* approve(scene, scene.org);
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "a.example.com");
            point(scene, "a.example.com");
            yield* TestClock.adjust("2 seconds");

            // The name left their Cloudflare account; what Cloudflare said minutes ago still stands.
            yield* control.zone("example.com", "moved");
            const asked = yield* control.calls;
            const fresh = yield* checked(scene, target, claimed.id);
            assert.strictEqual(fresh.acmeState, "waiting_for_dns");
            const unasked = yield* control.calls;
            assert.strictEqual(unasked, asked, "a recent answer is not asked for again");

            // Cloudflare cannot be reached: its last word stands, however old.
            yield* TestClock.adjust("6 minutes");
            yield* control.down(true);
            const blind = yield* checked(scene, target, claimed.id);
            assert.strictEqual(blind.acmeState, "waiting_for_dns");
            const kept = yield* zoneStatusOf(theirs.id);
            assert.deepStrictEqual(kept, ["active", 0]);

            // An unanswered question is not put again at once: the token is another organisation's.
            yield* control.down(false);
            const spared = yield* control.calls;
            const soon = yield* checked(scene, target, claimed.id);
            assert.strictEqual(soon.acmeState, "waiting_for_dns");
            const still = yield* control.calls;
            assert.strictEqual(still, spared);

            yield* TestClock.adjust("1 minute");
            const served = yield* checked(scene, target, claimed.id);
            assert.strictEqual(served.acmeState, "active");
            assert.strictEqual(served.verification.method, "org_override");
            const moved = yield* zoneStatusOf(theirs.id);
            assert.deepStrictEqual(moved, ["moved", 422_000]);
          }),
        ),
    );

    it.effect(
      "asks Cloudflare about another organisation's zone inside a proven one before an approval serves a claim",
      () =>
        onGateway(
          (scene) =>
            Effect.gen(function* () {
              const { target } = yield* provenOwner(scene);
              yield* approve(scene, scene.org);
              const rival = yield* otherOrg(scene, "rival");
              const theirs = yield* cloudflare(scene, rival.id, "sub.example.com");
              yield* TestClock.adjust("2 minutes");
              const claimed = yield* claim(scene, target, "a.sub.example.com");
              assert.strictEqual(claimed.acmeState, "waiting_for_dns");

              yield* TestClock.adjust("2 minutes");
              const served = yield* checked(scene, target, claimed.id);
              assert.strictEqual(
                served.acmeState,
                "active",
                "Cloudflare holds the zone as pending",
              );
              assert.strictEqual(served.verification.method, "zone");
              assert.strictEqual(served.dnsWarning?.detail, "DNS does not point at this node yet.");
              const [status, at] = yield* zoneStatusOf(theirs.id);
              assert.strictEqual(status, "pending");
              assert.isAbove(Number(at), 0, "asked again once the first answer had aged");
            }),
          { zones: [{ name: "sub.example.com", status: "pending" }] },
        ),
    );

    it.effect("drops the veto of a zone the integration's token no longer reads", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
          const rival = yield* otherOrg(scene, "rival");
          const theirs = yield* cloudflare(scene, rival.id, "example.com");
          yield* approve(scene, scene.org);
          const target = yield* httpUnit(scene, scene.org);
          const claimed = yield* claim(scene, target, "a.example.com");
          point(scene, "a.example.com");
          yield* TestClock.adjust("6 minutes");

          // A refusal that is not about the zone says nothing of it.
          yield* control.failNext("findZone", { status: 403 });
          const refused = yield* checked(scene, target, claimed.id);
          assert.strictEqual(refused.acmeState, "waiting_for_dns");

          yield* control.zone("example.com", null);
          yield* TestClock.adjust("1 minute");
          const served = yield* checked(scene, target, claimed.id);
          assert.strictEqual(served.acmeState, "active");
          const gone = yield* zoneStatusOf(theirs.id);
          assert.strictEqual(gone[0], "unseen");
        }),
      ),
    );

    it.effect("keeps the veto of a zone Cloudflare was never asked about until it answers", () =>
      onGateway(
        (scene) =>
          Effect.gen(function* () {
            const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
            const commits = yield* CommitCoordinator;
            const rival = yield* otherOrg(scene, "rival");
            const theirs = yield* cloudflare(scene, rival.id, "example.com");
            // As an integration made before the node kept what Cloudflare said.
            yield* commits.commit(
              SqlClient.SqlClient.use((sql) =>
                Effect.as(
                  sql`UPDATE integration SET zone_status = NULL, zone_status_at = NULL WHERE id = ${theirs.id}`,
                  { result: undefined },
                ),
              ),
            );
            yield* approve(scene, scene.org);
            yield* control.down(true);
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "a.example.com");
            point(scene, "a.example.com");
            yield* TestClock.adjust("2 seconds");
            const waiting = yield* checked(scene, target, claimed.id);
            assert.strictEqual(waiting.acmeState, "waiting_for_dns");
            assert.include(waiting.lastCheck?.summary, UNANSWERED);

            yield* control.down(false);
            yield* TestClock.adjust("1 minute");
            const served = yield* checked(scene, target, claimed.id);
            assert.strictEqual(served.acmeState, "active", "Cloudflare holds the zone as pending");
            const seen = yield* zoneStatusOf(theirs.id);
            assert.deepStrictEqual(seen, ["pending", 62_000]);
          }),
        { zones: [{ name: "example.com", status: "pending" }] },
      ),
    );
  });

  describe("catalog/Domains manual verification", () => {
    it.effect(
      "serves a claim on a node admin's word, whatever DNS says, and records who gave it",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "internal.example.com");
            const verified = yield* domains
              .verify(scene.admin, target.unit.id, claimed.id)
              .pipe(Effect.map(TestCatalog.asHttp));
            assert.strictEqual(verified.acmeState, "active");
            assert.strictEqual(verified.verification.method, "manual");
            assert.match(String(verified.verification.by), /^person:/u);
            const [entry] = yield* history("domain.verified.manually");
            assert.deepStrictEqual(entry, [
              verified.verification.by,
              scene.org,
              target.unit.id,
              `{"domainId":"${claimed.id}","hostname":"internal.example.com"}`,
            ]);

            yield* domains.verify(scene.admin, target.unit.id, claimed.id);
            const entries = yield* history("domain.verified.manually");
            assert.lengthOf(entries, 1, "once verified, it stays");
          }),
        ),
    );

    it.effect(
      "is a node admin's to give within another organisation's Cloudflare zone, never within one it proved",
      () =>
        onGateway((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const rival = yield* otherOrg(scene, "rival");
            yield* cloudflare(scene, rival.id, "example.com");
            const target = yield* httpUnit(scene, scene.org);
            const claimed = yield* claim(scene, target, "a.example.com");
            const verified = yield* domains
              .verify(scene.admin, target.unit.id, claimed.id)
              .pipe(Effect.map(TestCatalog.asHttp));
            assert.strictEqual(verified.verification.method, "manual");
            const [entry] = yield* history("domain.verified.manually");
            assert.strictEqual(
              entry?.[3],
              `{"domainId":"${claimed.id}","hostname":"a.example.com","despite":"Another organisation's Cloudflare integration holds example.com active."}`,
              "what the admin overrode is on record",
            );

            // The rival proves example.org by serving a name of it with its record at the apex.
            const theirs = yield* httpUnit(scene, rival.id, "theirs");
            const home = yield* claim(scene, theirs, "home.example.org");
            const record = home.verification.zoneRecord ?? assert.fail("example.org is a zone");
            scene.txt.set(record.name, [[record.value]]);
            point(scene, "home.example.org");
            const proven = yield* checked(scene, theirs, home.id);
            assert.strictEqual(proven.verification.method, "zone");
            const wanted = yield* claim(scene, target, "a.example.org");
            const refused = yield* Effect.flip(
              domains.verify(scene.admin, target.unit.id, wanted.id),
            );
            assert.strictEqual(refused._tag, "Conflict");
          }),
        ),
    );

    it.effect("hands no name another project holds to a manually verified claim", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const rival = yield* otherOrg(scene, "rival");
          const theirs = yield* httpUnit(scene, rival.id, "theirs");
          const mine = yield* httpUnit(scene, scene.org, "mine");
          const late = yield* claim(scene, mine, "play.example.com");
          const early = yield* claim(scene, theirs, "play.example.com");
          TestCatalog.pointHere(scene, early);
          const earlyState = yield* domains.checkDns(early.id);
          assert.strictEqual(earlyState, "active");
          const gone = yield* refusal(domains.verify(scene.admin, mine.unit.id, late.id));
          assert.strictEqual(gone, "NotFound", "the verified claim dropped the one it overlaps");
          const again = yield* refusal(
            domains.claim(scene.admin, mine.unit.id, {
              portId: mine.port.id,
              hostname: "play.example.com",
            }),
          );
          assert.strictEqual(again, "Conflict");
        }),
      ),
    );
  });

  describe("catalog/Domains origin lock", () => {
    it.effect("refuses an origin lock on a DNS-only record alloco keeps", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integration = yield* cloudflare(scene, scene.org, "example.com");
          const target = yield* httpUnit(scene, scene.org);
          const dnsOnly = {
            portId: target.port.id,
            hostname: "locked.example.com",
            dnsIntegrationId: integration.id,
            provisionDns: true,
          };
          const refused = yield* refusal(
            domains.claim(scene.admin, target.unit.id, { ...dnsOnly, originLock: true }),
          );
          assert.strictEqual(refused, "Invalid");
          const { domain } = yield* domains.claim(scene.admin, target.unit.id, dnsOnly);
          const later = yield* refusal(
            domains.update(scene.admin, target.unit.id, domain.id, { originLock: true }),
          );
          assert.strictEqual(later, "Invalid");
          const proxied = yield* domains.update(scene.admin, target.unit.id, domain.id, {
            originLock: true,
            proxied: true,
          });
          assert.isTrue(TestCatalog.asHttp(proxied).originLock);
        }),
      ),
    );

    it.effect("warns when a locked name resolves straight to the node, saying how it knows", () =>
      onGateway((scene) =>
        Effect.gen(function* () {
          yield* (yield* CaddySync).refreshCloudflare;
          const target = yield* httpUnit(scene, scene.org);
          const claimed = yield* claim(scene, target, "locked.example.com", { originLock: true });
          TestCatalog.pointHere(scene, claimed);
          const direct = yield* checked(scene, target, claimed.id);
          assert.strictEqual(direct.acmeState, "active");
          assert.deepStrictEqual(
            Arr.map(direct.lastCheck?.warnings ?? [], ({ code, source }) => ({ code, source })),
            [{ code: "origin_lock_unproxied", source: "dns" }],
          );
          assert.include(direct.lastCheck?.warnings[0]?.detail, NODE_IP);

          point(scene, "locked.example.com", [EDGE_IP]);
          const proxied = yield* checked(scene, target, claimed.id);
          assert.deepStrictEqual(proxied.lastCheck?.warnings, []);
          assert.isNull(proxied.dnsWarning, "Cloudflare's edge is where a locked name belongs");
        }),
      ),
    );
  });
});
