import { Access, type Gateway, type Ids } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { refusal } from "#access/TestAccess.ts";
import { Integrations } from "#catalog/Integrations.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import {
  type Scene,
  type Target,
  httpUnit,
  NODE_IP,
  otherOrg,
  gameUnit,
  direct,
  claim,
  asDirect,
  TOKEN,
  OTHER_TOKEN,
  cloudflare,
} from "#catalog/TestCatalog.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { CaddySync } from "./CaddySync.ts";
import { DnsRecords } from "./DnsRecords.ts";
import { Domains } from "./Domains.ts";
import * as FakeCloudflareDns from "./FakeCloudflareDns.ts";

const EDGE_IP = "173.245.48.10";
const onGateway = TestCatalog.gatewayTest();

const play = Effect.fn("DomainVerificationTest.play")(function* (scene: Scene) {
  const target = yield* httpUnit(scene.admin, scene.org);
  const claimed = yield* claim(scene, target, "play.example.com");
  return { target, claimed };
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

const history = (verb: string) =>
  TestAccess.select`
    SELECT actor, organisation_id, unit_id, detail_json FROM history_entry WHERE verb = ${verb}
    ORDER BY at, seq
  `;

const checkOf = (
  domain: Gateway.HttpDomain,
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
  const target = yield* httpUnit(scene.admin, scene.org, "owner");
  const home = yield* claim(scene, target, "home.example.com");
  const record = home.verification.zoneRecord ?? assert.fail("example.com is a zone");
  scene.txt.set(record.name, [[record.value]]);
  point(scene, "home.example.com");
  const served = yield* checked(scene, target, home.id);
  assert.strictEqual(served.acmeState, "active");
  return { target, home: served, record };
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

const NOT_ACTIVE =
  "Cloudflare holds example.com as pending, not active. Finish setting up the zone in Cloudflare: until the zone is active, this domain does not reserve its hostname and Alloco will not write DNS records. Alloco checks again every minute.";

layer(TestStore.platform, { buildPerTest: true })("catalog domain verification", (it) => {
  describe("domains/Domains direct claims", () => {
    it.effect(
      "holds no name and writes no record through a zone Cloudflare has only pending",
      onGateway(
        function* (scene) {
          const squatter = yield* otherOrg(scene, "squatter");
          // Anyone may add any name to a Cloudflare account, and mint a token that reads it.
          const theirs = yield* cloudflare(scene, squatter.id);
          const game = yield* gameUnit(scene, squatter.id);
          const squat = yield* direct(scene, game, "app.example.com", theirs.id);
          assert.deepStrictEqual(squat.dns, { state: "failed", detail: NOT_ACTIVE });
          const written = yield* published;
          assert.deepStrictEqual(written, []);
          const still = yield* domainsOf(scene, game);
          assert.deepStrictEqual(still, [`app.example.com failed: ${NOT_ACTIVE}`]);

          // The name's owner claims it, and proves it with the claim's TXT record.
          const target = yield* httpUnit(scene.admin, scene.org);
          const claimed = yield* claim(scene, target, "app.example.com");
          TestCatalog.pointHere(scene, claimed);
          const served = yield* checked(scene, target, claimed.id);
          assert.strictEqual(served.acmeState, "active");
          assert.strictEqual(served.verification.method, "txt");
          const left = yield* domainsOf(scene, game);
          assert.deepStrictEqual(left, [], "a verified claim drops the one that only waited");
          const again = yield* refusal(direct(scene, game, "app.example.com", theirs.id));
          assert.strictEqual(again, "Conflict");
        },
        { zones: [{ name: "example.com", status: "pending" }] },
      ),
    );

    it.effect(
      "takes no name in a zone another organisation proved",
      onGateway(function* (scene) {
        const owner = yield* provenOwner(scene);
        const rival = yield* otherOrg(scene, "rival");
        // Cloudflare calls the rival's zone active: only the proof on record says otherwise.
        const theirs = yield* cloudflare(scene, rival.id);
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
    );

    it.effect(
      "waits while Cloudflare cannot be asked, and keeps what it holds once the zone was active",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
        const integration = yield* cloudflare(scene);
        const game = yield* gameUnit(scene);
        yield* control.down(true);
        const waiting = yield* direct(scene, game, "play.example.com", integration.id);
        assert.strictEqual(waiting.dns.state, "failed");
        assert.strictEqual(
          waiting.dns.detail,
          "Cloudflare could not be asked about example.com: connection refused. Until Cloudflare marks the zone active, this domain does not reserve its hostname and Alloco will not write DNS records. Alloco checks again every minute.",
        );
        yield* control.down(false);
        const unwritten = yield* published;
        assert.deepStrictEqual(unwritten, [], "a pass writes nothing for a claim that waits");

        yield* domains.checkWaiting;
        const held = yield* domainsOf(scene, game);
        assert.deepStrictEqual(held, ["play.example.com pending: -"]);
        const written = yield* published;
        assert.deepStrictEqual(written, [`A play.example.com ${NODE_IP}`]);

        // The zone leaving Cloudflare later takes nothing from a claim that proved itself.
        yield* control.zone("example.com", "moved");
        yield* domains.checkWaiting;
        const rival = yield* otherOrg(scene, "rival");
        const target = yield* httpUnit(scene.admin, rival.id);
        const refused = yield* refusal(claim(scene, target, "play.example.com"));
        assert.strictEqual(refused, "Conflict");
        const kept = yield* domainsOf(scene, game);
        assert.deepStrictEqual(kept, ["play.example.com synced: -"]);
      }),
    );

    it.effect(
      "asks Cloudflare at once on retry, and drops the claims that only waited",
      onGateway(
        function* (scene) {
          const domains = yield* Domains;
          const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene);
          const waiting = yield* direct(scene, game, "play.example.com", integration.id);
          assert.strictEqual(waiting.dns.detail, NOT_ACTIVE);
          const rival = yield* otherOrg(scene, "rival");
          const target = yield* httpUnit(scene.admin, rival.id);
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
        },
        { zones: [{ name: "example.com", status: "pending" }] },
      ),
    );
  });

  describe("domains/Domains retry", () => {
    it.effect(
      "checks DNS before answering, and answers with what it found",
      onGateway(function* (scene) {
        const { target, claimed } = yield* play(scene);
        assert.strictEqual(claimed.acmeState, "waiting_for_dns");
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
        const again = yield* retried(scene, target, claimed.id);
        assert.strictEqual(again.acmeState, "active");
        scene.txt.delete(claimed.verification.name);
        const warned = yield* (yield* Domains).checkServed;
        assert.strictEqual(warned, 0);
        const kept = yield* reread(scene, target, claimed.id);
        assert.isNull(kept.dnsWarning);
        assert.deepStrictEqual(
          Arr.map(kept.lastCheck?.checks ?? [], (check) => check.check),
          ["address"],
          "a verified claim's ownership is not asked for again",
        );
      }),
    );
  });

  describe("domains/Domains last check", () => {
    it.effect(
      "tells a missing TXT record from a wrong one, and names every stale address",
      onGateway(function* (scene) {
        const { target, claimed } = yield* play(scene);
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
    );

    it.effect(
      "says a resolver could not be asked, and keeps an active claim's warning as it was",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const { target, claimed } = yield* play(scene);
        scene.failing.add("play.example.com");
        const failed = yield* checked(scene, target, claimed.id);
        const address = checkOf(failed, "address");
        assert.strictEqual(address.status, "lookup_failed");
        assert.include(address.error, "ESERVFAIL");
        assert.deepStrictEqual(address.found, []);
        assert.include(failed.lastCheck?.summary, "DNS could not be asked about play.example.com");

        scene.failing.clear();
        TestCatalog.pointHere(scene, claimed);
        const claimedState = yield* domains.checkDns(claimed.id);
        assert.strictEqual(claimedState, "active");
        scene.failing.add("play.example.com");
        const blind = yield* checked(scene, target, claimed.id);
        assert.isNull(blind.dnsWarning, "an unanswered question is not a moved record");
        assert.strictEqual(checkOf(blind, "address").status, "lookup_failed");
      }),
    );

    it.effect(
      "says when it last ran, and tells the panel only when it finds something new",
      onGateway(function* (scene) {
        const { target, claimed } = yield* play(scene);
        const first = yield* checked(scene, target, claimed.id);
        const seq = TestAccess.select`SELECT event_seq FROM installation`;
        const before = yield* seq;
        yield* TestClock.adjust("10 minutes");
        const second = yield* checked(scene, target, claimed.id);
        const ran = (domain: typeof first) =>
          domain.lastCheck === null ? 0 : DateTime.toEpochMillis(domain.lastCheck.checkedAt);
        assert.strictEqual(ran(second) - ran(first), 600_000);
        assert.deepStrictEqual(second.lastCheck?.checks, first.lastCheck?.checks);
        const after = yield* seq;
        assert.deepStrictEqual(after, before);
      }),
    );

    it.effect(
      "reads a check stored before checks said why a resolver was asked or what they left out",
      onGateway(function* (scene) {
        const { target, claimed } = yield* play(scene);
        const older = `{"checkedAt":"2026-01-01T00:00:00.000Z","summary":"play.example.com has no A or AAAA record yet.","checks":[{"check":"address","status":"missing","name":"play.example.com","expected":["${NODE_IP}"],"found":[],"resolver":{"kind":"recursive","server":"1.1.1.1","name":null,"zone":null},"error":null}],"warnings":[]}`;
        yield* TestStore.write(
          WriteSql.use(
            (sql) =>
              sql`UPDATE domain_claim SET last_check_json = ${older} WHERE id = ${claimed.id}`,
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
    );
  });

  describe("domains/Domains slow lookups", () => {
    it.effect(
      "keeps what the other lookups found when some never answer",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const { target, claimed } = yield* play(scene);
        yield* TestClock.adjust("2 seconds");
        const waitedOut = Effect.gen(function* () {
          const check = yield* Effect.forkChild(domains.checkDns(claimed.id));
          yield* TestClock.adjust("2 minutes");
          yield* Fiber.join(check);
          const domain = yield* reread(scene, target, claimed.id);
          const checks = domain.lastCheck?.checks ?? [];
          return [
            domain.acmeState,
            ...Arr.map(checks, ({ check, status, error }) => [check, error ?? status]),
          ];
        });

        scene.hanging.add("play.example.com").add(claimed.verification.name);
        scene.hanging.add("_alloco-verify.example.com");
        const blind = yield* waitedOut;
        assert.deepStrictEqual(blind, [
          "waiting_for_dns",
          ["address", "no answer in 8s"],
          ["txt", "no answer in 8s"],
          ["zone_txt", "no answer in 8s"],
        ]);
        scene.hanging.delete("play.example.com");
        scene.hanging.delete(claimed.verification.name);
        TestCatalog.pointHere(scene, claimed);
        const served = yield* waitedOut;
        assert.deepStrictEqual(
          served,
          ["active", ["address", "ok"], ["txt", "ok"], ["zone_txt", "no answer in 8s"]],
          "the apex's record was never needed",
        );
      }),
    );
  });

  describe("domains/Domains proof", () => {
    it.effect(
      "takes the organisation's own active Cloudflare zone as proof, with no TXT record",
      onGateway(
        function* (scene) {
          const integration = yield* cloudflare(scene);
          const target = yield* httpUnit(scene.admin, scene.org);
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
        },
        { zones: [{ name: "example.com", tokens: [TOKEN] }] },
      ),
    );

    it.effect(
      "takes no zone Cloudflare holds as pending, cannot find, or cannot be asked about",
      onGateway(
        function* (scene) {
          const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
          yield* cloudflare(scene);
          const target = yield* httpUnit(scene.admin, scene.org);
          const claimed = yield* claim(scene, target, "a.example.com");
          point(scene, "a.example.com");

          const added = yield* checked(scene, target, claimed.id);
          assert.strictEqual(added.acmeState, "waiting_for_dns");
          const zone = checkOf(added, "cloudflare");
          assert.strictEqual(zone.status, "wrong_value");
          assert.deepStrictEqual(zone.found, [{ type: "zone", value: "pending", matches: false }]);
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
        },
        { zones: [{ name: "example.com", tokens: [TOKEN], status: "pending" }] },
      ),
    );

    describe("while Cloudflare is being asked", () => {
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
        const integration = yield* cloudflare(scene);
        const target = yield* httpUnit(scene.admin, scene.org);
        const claimed = yield* claim(scene, target, "a.example.com");
        yield* TestClock.adjust("2 seconds");
        const before = yield* checked(scene, target, claimed.id);
        assert.strictEqual(checkOf(before, "cloudflare").status, "ok");
        point(scene, "a.example.com");
        yield* control.before("findZone", Effect.orDie(change({ integration, target })));
        const state = yield* (yield* Domains).checkDns(claimed.id);
        return { state, target, claimed, integration };
      });

      it.effect(
        "discards its answer once the integration it came through is deleted",
        onGateway(function* (scene) {
          const integrations = yield* Integrations;
          const { state, target, claimed } = yield* changedInFlight(scene, ({ integration }) =>
            integrations.delete(scene.admin, scene.org, integration.id),
          );
          assert.strictEqual(state, "waiting_for_dns");
          const waiting = yield* reread(scene, target, claimed.id);
          assert.include(waiting.lastCheck?.summary, "changed while it was being checked");
          const again = yield* checked(scene, target, claimed.id);
          assert.strictEqual(again.acmeState, "waiting_for_dns", "nothing proves it any more");
        }, ZONES),
      );

      it.effect.each([
        { changed: "token", input: { credential: Redacted.make(OTHER_TOKEN) }, next: "active" },
        { changed: "zone", input: { address: "example.org" }, next: "waiting_for_dns" },
      ])("discards its answer once the integration's $changed is replaced", ({ input, next }) =>
        onGateway(function* (scene) {
          const integrations = yield* Integrations;
          const { state, target, claimed } = yield* changedInFlight(scene, ({ integration }) =>
            integrations.update(scene.admin, scene.org, integration.id, {
              revision: integration.revision,
              ...input,
            }),
          );
          assert.strictEqual(state, "waiting_for_dns", "the old answer proves nothing");
          const again = yield* checked(scene, target, claimed.id);
          assert.strictEqual(again.acmeState, next);
        }, ZONES)(),
      );

      it.effect(
        "holds no TCP or UDP name on an answer its integration's replaced token got",
        onGateway(function* (scene) {
          const domains = yield* Domains;
          const integrations = yield* Integrations;
          const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene);
          yield* control.down(true);
          const waiting = yield* direct(scene, game, "play.example.com", integration.id);
          yield* control.down(false);
          yield* control.before(
            "findZone",
            Effect.orDie(
              integrations.update(scene.admin, scene.org, integration.id, {
                revision: integration.revision,
                credential: Redacted.make(OTHER_TOKEN),
              }),
            ),
          );
          const held = () =>
            TestAccess.select`SELECT held_at IS NOT NULL FROM domain_claim WHERE id = ${waiting.id}`;
          yield* domains.checkWaiting;
          const stale = yield* held();
          assert.deepStrictEqual(stale, [[0]], "the old answer proves nothing");
          yield* domains.checkWaiting;
          const fresh = yield* held();
          assert.deepStrictEqual(fresh, [[1]]);
        }, ZONES),
      );

      it.effect(
        "holds no TCP or UDP name that moved to an integration nobody asked about",
        onGateway(function* (scene) {
          const domains = yield* Domains;
          const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
          const asked = yield* cloudflare(scene);
          const other = yield* cloudflare(scene, scene.org, "example.com", OTHER_TOKEN, "Other");
          const game = yield* gameUnit(scene);
          yield* control.down(true);
          const waiting = yield* direct(scene, game, "play.example.com", asked.id);
          yield* control.down(false);
          const move = { dnsIntegrationId: other.id };
          yield* control.after(
            "findZone",
            domains
              .update(scene.admin, game.unit.id, waiting.id, move)
              .pipe(Effect.andThen(control.zone("example.com", "moved")), Effect.orDie),
          );
          yield* domains.checkWaiting;
          const held = yield* TestAccess.select`
            SELECT held_at IS NOT NULL, dns_integration_id FROM domain_claim
            WHERE id = ${waiting.id}
          `;
          assert.deepStrictEqual(held, [[0, other.id]]);
        }, ZONES),
      );

      it.effect(
        "checks the later domains of a sweep with the token replaced during it",
        onGateway(function* (scene) {
          const integrations = yield* Integrations;
          const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene);
          yield* control.down(true);
          for (const name of ["a", "b", "c", "d", "e"]) {
            yield* direct(scene, game, `${name}.example.com`, integration.id);
          }
          yield* control.down(false);
          yield* control.before(
            "findZone",
            Effect.orDie(
              integrations.update(scene.admin, scene.org, integration.id, {
                revision: integration.revision,
                credential: Redacted.make(OTHER_TOKEN),
              }),
            ),
          );
          yield* (yield* Domains).checkWaiting;
          const held = yield* TestAccess.select`
            SELECT count(*) FROM domain_claim WHERE held_at IS NOT NULL
          `;
          assert.deepStrictEqual(held, [[1]], "four were asked about with the old token");
        }, ZONES),
      );

      it.effect(
        "discards its answer once the claim is another organisation's",
        onGateway(function* (scene) {
          const rival = yield* otherOrg(scene, "rival");
          const destination = yield* TestAccess.project(rival.id, "destination");
          const commits = yield* CommitCoordinator;
          const { state, target, claimed } = yield* changedInFlight(scene, ({ target }) =>
            commits.commit(
              WriteSql.use((sql) =>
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
        }, ZONES),
      );
    });

    it.effect(
      "gives another organisation's Cloudflare zone to nobody else",
      onGateway(function* (scene) {
        const control = yield* FakeCloudflareDns.FakeCloudflareDnsControl;
        const rival = yield* otherOrg(scene, "rival");
        yield* cloudflare(scene, rival.id);
        const target = yield* httpUnit(scene.admin, scene.org);
        const claimed = yield* claim(scene, target, "a.example.com");
        point(scene, "a.example.com");
        yield* TestClock.adjust("1 hour");
        const before = yield* control.calls;
        const waiting = yield* checked(scene, target, claimed.id);
        const after = yield* control.calls;
        assert.strictEqual(after, before, "a claim that needs its own proof asks nothing of it");
        assert.strictEqual(waiting.acmeState, "waiting_for_dns");
        assert.notInclude(
          Arr.map(waiting.lastCheck?.checks ?? [], (check) => check.check),
          "cloudflare",
          "another organisation's token is never used",
        );
      }),
    );
  });

  describe("domains/Domains zones", () => {
    it.effect(
      "verifies a zone once per organisation, and its other names inherit",
      onGateway(function* (scene) {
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
        const sibling = yield* httpUnit(scene.admin, scene.org, "sibling");
        const deep = yield* claim(scene, sibling, "a.b.example.com");
        assert.deepStrictEqual(deep.verification.zoneRecord, record, "one record per organisation");
        point(scene, "a.b.example.com");
        const inherited = yield* checked(scene, sibling, deep.id);
        assert.strictEqual(inherited.acmeState, "active");
        assert.deepStrictEqual(
          { method: inherited.verification.method, zone: inherited.verification.zone },
          { method: "zone", zone: "example.com" },
        );
      }),
    );

    it.effect(
      "takes an apex claim's own TXT record as proof of its zone",
      onGateway(function* (scene) {
        const target = yield* httpUnit(scene.admin, scene.org);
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
    );

    it.effect(
      "never takes a public suffix for a zone",
      onGateway(function* (scene) {
        const target = yield* httpUnit(scene.admin, scene.org);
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
    );

    it.effect(
      "keeps a proven zone from another organisation's proofless claims, not its proven ones",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        yield* provenOwner(scene);
        const rival = yield* otherOrg(scene, "rival");
        yield* approve(scene, rival.id);
        const theirs = yield* httpUnit(scene.admin, rival.id, "theirs");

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
        const manual = yield* Effect.flip(domains.verify(scene.admin, theirs.unit.id, claimed.id));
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
    );

    it.effect(
      "forgets a zone a node admin revokes, keeping what it already verified",
      onGateway(function* (scene) {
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
    );
  });

  describe("domains/Domains settings", () => {
    it.effect(
      "saves settings against the revision they were read at, and asks the resolvers named",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const { value: defaults } = yield* domains.settings(scene.admin);
        assert.deepStrictEqual(defaults, { dnsResolvers: ["1.1.1.1", "8.8.8.8"], revision: 1 });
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
        const { target, claimed } = yield* play(scene);
        const asked = yield* checked(scene, target, claimed.id);
        assert.strictEqual(checkOf(asked, "address").resolver?.server, "9.9.9.9");
      }),
    );
  });

  describe("domains/Domains approved domains", () => {
    it.effect(
      "approves domains on a node admin's word alone, and records who gave it",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const tenant = yield* otherOrg(scene, "tenant");
        const owner = yield* TestAccess.join(
          scene.admin,
          "olive",
          Access.orgScope(tenant.id),
          Access.OWNER_ROLE_ID,
        );
        const target = yield* httpUnit(scene.admin, tenant.id);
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
    );

    it.effect(
      "verifies an approved claim as it is made, by its exact name or a wildcard beneath it",
      onGateway(function* (scene) {
        const target = yield* httpUnit(scene.admin, scene.org);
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
    );

    it.effect(
      "says an approved claim's DNS has yet to arrive, until it has once",
      onGateway(function* (scene) {
        const target = yield* httpUnit(scene.admin, scene.org);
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
        scene.failing.add("play.example.com");
        const blind = yield* checked(scene, target, made.id);
        assert.isNull(blind.dnsWarning);
        scene.failing.clear();
        point(scene, "play.example.com", ["192.0.2.111"]);
        const moved = yield* checked(scene, target, made.id);
        assert.strictEqual(moved.dnsWarning?.detail, "DNS no longer points at this node.");
      }),
    );

    it.effect(
      "approves no public suffix, and saves against the revision read",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        for (const host of [
          "co.uk",
          "*.co.uk",
          "github.io",
          "*.github.io",
          "a.*.example.com",
          "192.0.2.1",
        ]) {
          const denied = yield* refusal(approve(scene, scene.org, [host]));
          assert.strictEqual(denied, "Invalid", host);
        }
        const stale = yield* refusal(
          domains.setOrgVerification(scene.admin, scene.org, {
            revision: 3,
            approvedDomains: [],
          }),
        );
        assert.strictEqual(stale, "Conflict");
      }),
    );
  });

  describe("domains/Domains manual verification", () => {
    it.effect(
      "serves a claim on a node admin's word, whatever DNS says, and records who gave it",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const target = yield* httpUnit(scene.admin, scene.org);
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
    );
  });

  describe("domains/Domains origin lock", () => {
    it.effect(
      "refuses an origin lock on a DNS-only record alloco keeps",
      onGateway(function* (scene) {
        const domains = yield* Domains;
        const integration = yield* cloudflare(scene);
        const target = yield* httpUnit(scene.admin, scene.org);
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
    );

    it.effect(
      "warns when a locked name resolves straight to the node, saying how it knows",
      onGateway(function* (scene) {
        yield* (yield* CaddySync).refreshCloudflare;
        const target = yield* httpUnit(scene.admin, scene.org);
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
    );
  });
});
