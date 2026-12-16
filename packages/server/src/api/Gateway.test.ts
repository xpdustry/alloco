import { Access, Catalog, Gateway } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  elsewhere,
  inviteBob,
  jsonText,
  PASSWORD,
  refused,
  type Sent,
  sessionOf,
  signIn,
  withAdmin,
  withSeed,
} from "./TestHttp.ts";

const TOKEN = "cf-token-0123456789abcdef";
const MISSING_INTEGRATION = "int_01m83gn9e8ef7bz15dxksj99sv";

/** Whether a login's session cookie came back `Secure`. */
const secureOf = (sent: Sent) => sessionOf(sent).options?.secure === true;
const decodeIntegration = as(Gateway.Integration);

/** Nothing the API answered holds the credential, in any field. */
const expectSecretless = (json: unknown) =>
  Effect.map(jsonText(json), (text) => assert.notInclude(text, TOKEN));
const decodeDomain = as(Gateway.Domain);
const decodeStatus = as(Gateway.GatewayStatus);
const decodeRefusal = as(
  Schema.Struct({ code: Schema.String, pointer: Schema.optionalKey(Schema.String) }),
);

layer(TestStore.platform, { buildPerTest: true })("gateway routes", (it) => {
  describe("integrations", () => {
    it.effect(
      "stores a credential write-only, updates, deletes, and hides other orgs",
      withAdmin(function* ({ send, cookie }, { org }) {
        const base = `/v1/orgs/${org}/integrations`;
        const made = yield* send.post(base, cookie, {
          name: "dns",
          kind: "cloudflare",
          address: "example.com",
          credential: TOKEN,
        });
        assert.strictEqual(made.status, 201);
        yield* expectSecretless(made.json);
        const integration = yield* decodeIntegration(made.json);
        assert.isTrue(integration.hasCredential);

        const listed = yield* send.get(base, cookie);
        yield* expectSecretless(listed.json);
        const list = yield* as(Gateway.IntegrationList)(listed.json);
        assert.deepStrictEqual(
          list.integrations.map((one) => one.id),
          [integration.id],
        );

        const renamed = yield* send.patch(`${base}/${integration.id}`, cookie, {
          revision: integration.revision,
          name: "dns-2",
          credential: `${TOKEN}-new`,
        });
        assert.strictEqual(renamed.status, 200);
        yield* expectSecretless(renamed.json);
        assert.strictEqual((yield* decodeIntegration(renamed.json)).name, "dns-2");
        yield* refused(
          send.patch(`${base}/${integration.id}`, cookie, {
            revision: integration.revision,
            name: "stale",
          }),
          409,
        );

        const other = yield* elsewhere(send, cookie);
        yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
        const bob = yield* signIn(send, "bob");
        yield* answersProblem(send.get(base, bob), 404);
        const hidden = yield* send.delete(`${base}/${integration.id}`, bob);
        yield* answersProblem(Effect.succeed(hidden), 404);

        yield* answers(send.delete(`${base}/${integration.id}`, cookie), 204);
        const after = yield* send.get(base, cookie).pipe(bodyAs(Gateway.IntegrationList));
        assert.deepStrictEqual(after.integrations, []);
      }),
    );
  });

  describe("domains", () => {
    it.effect(
      "claims, updates, retries and releases a unit's domain; strangers see none",
      withSeed(function* ({ send, cookie, first }) {
        const port = yield* send
          .post(`/v1/units/${first.id}/ports`, cookie, {
            containerPort: 8080,
            protocol: "tcp",
            http: true,
          })
          .pipe(bodyAs(Catalog.UnitPort));
        const base = `/v1/units/${first.id}/domains`;
        const claimed = yield* send.post(base, cookie, {
          portId: port.id,
          hostname: "play.example.com",
        });
        assert.strictEqual(claimed.status, 201);
        const domain = yield* decodeDomain(claimed.json);
        assert.strictEqual(domain.kind === "http" && domain.acmeState, "waiting_for_dns");
        yield* refused(send.post(base, cookie, { portId: port.id, hostname: "10.0.0.1" }), 422);

        const locked = yield* send
          .patch(`${base}/${domain.id}`, cookie, { originLock: true })
          .pipe(bodyAs(Gateway.Domain));
        assert.isTrue(locked.kind === "http" && locked.originLock);
        const retried = yield* send.post(`${base}/${domain.id}/retry`, cookie);
        assert.strictEqual(retried.status, 200);
        const checked = yield* decodeDomain(retried.json);
        assert.strictEqual(checked.id, domain.id);
        assert.deepStrictEqual(
          checked.kind === "http" && checked.lastCheck?.checks.map((check) => check.status),
          ["missing", "missing", "missing"],
          "a retry answers with what its check found",
        );

        const other = yield* elsewhere(send, cookie);
        yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
        const bob = yield* signIn(send, "bob");
        const hidden = yield* send.get(base, bob);
        yield* answersProblem(Effect.succeed(hidden), 404);
        assert.deepInclude(hidden.json, { id: first.id });

        const listed = yield* send.get(base, cookie).pipe(bodyAs(Gateway.DomainList));
        assert.deepStrictEqual(
          listed.domains.map((one) => one.hostname),
          ["play.example.com"],
        );
        yield* answers(send.delete(`${base}/${domain.id}`, cookie), 204);
        yield* answersProblem(send.post(`${base}/${domain.id}/retry`, cookie), 404);
      }),
    );
  });

  describe("domain routing", () => {
    it.effect(
      "redirects or routes paths to the organisation's ports, pointing at the field it refuses",
      withSeed(function* ({ send, cookie, first, second }) {
        const httpPort = (unit: string) =>
          send
            .post(`/v1/units/${unit}/ports`, cookie, {
              containerPort: 8080,
              protocol: "tcp",
              http: true,
            })
            .pipe(bodyAs(Catalog.UnitPort));
        const web = yield* httpPort(first.id);
        const api = yield* httpPort(second.id);
        const base = `/v1/units/${first.id}/domains`;

        const plain = yield* send
          .post(base, cookie, { portId: web.id, hostname: "plain.example.com" })
          .pipe(bodyAs(Gateway.Domain));
        assert.deepInclude(plain, { redirect: null, routes: [] });

        const claimed = yield* send.post(base, cookie, {
          portId: web.id,
          hostname: "app.example.com",
          routes: [{ path: "/api/*", portId: api.id, stripPrefix: true }],
        });
        assert.strictEqual(claimed.status, 201);
        const routed = yield* decodeDomain(claimed.json);
        assert.deepInclude(routed, {
          redirect: null,
          routes: [{ path: "/api/*", portId: api.id, unitId: second.id, stripPrefix: true }],
        });
        const targetDomains = send
          .get(`/v1/units/${second.id}/domains`, cookie)
          .pipe(bodyAs(Gateway.DomainList));
        const target = yield* targetDomains;
        assert.deepStrictEqual(target.domains, []);
        assert.deepStrictEqual(target.routedPortIds, [api.id]);

        const edit = (json: unknown) => send.patch(`${base}/${routed.id}`, cookie, json);
        const pointerOf = Effect.fn("pointerOf")(function* (json: unknown) {
          const sent = yield* edit(json);
          yield* answersProblem(Effect.succeed(sent), 422);
          const problem = yield* decodeRefusal(sent.json);
          assert.strictEqual(problem.code, "invalid_domain");
          return problem.pointer;
        });
        const redirect: Gateway.DomainRedirect = {
          to: "https://www.example.com",
          status: 308,
          preservePath: true,
        };
        const pointers = yield* Effect.all(
          [
            pointerOf({
              routes: [
                { path: "/api/*", portId: api.id, stripPrefix: false },
                { path: "/api/../admin/*", portId: api.id, stripPrefix: false },
              ],
            }),
            pointerOf({
              routes: [
                { path: "/api/*", portId: api.id, stripPrefix: false },
                { path: "/API/*", portId: web.id, stripPrefix: false },
              ],
            }),
            pointerOf({ redirect }),
            pointerOf({
              redirect,
              routes: [{ path: "/x/*", portId: api.id, stripPrefix: false }],
            }),
            pointerOf({
              redirect: { ...redirect, to: "https://app.example.com/" },
              routes: [],
            }),
            pointerOf({
              redirect: { ...redirect, to: "https://x.example.com{uri}" },
              routes: [],
            }),
            pointerOf({ redirect: { ...redirect, to: "https:new.example.org" }, routes: [] }),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(pointers, [
          "/routes/1/path",
          "/routes/1/path",
          "/redirect",
          "/routes",
          "/redirect/to",
          "/redirect/to",
          "/redirect/to",
        ]);

        const other = yield* elsewhere(send, cookie);
        const foreign = yield* httpPort(other.unit.id);
        const foreignPointer = yield* pointerOf({
          routes: [{ path: "/x/*", portId: foreign.id, stripPrefix: false }],
        });
        assert.strictEqual(
          foreignPointer,
          "/routes/0/portId",
          "a node admin who sees another organisation's port still cannot route to it",
        );

        const redirected = yield* edit({ redirect, routes: [] }).pipe(bodyAs(Gateway.Domain));
        assert.deepInclude(redirected, { redirect, routes: [] });
        assert.deepStrictEqual((yield* targetDomains).routedPortIds, []);
        const canonical = yield* edit({
          redirect: { ...redirect, to: "HTTPS://WWW.Example.com:443" },
        }).pipe(bodyAs(Gateway.Domain));
        assert.deepInclude(canonical, { redirect, routes: [] }, "kept as browsers read it");
        const back = yield* edit({ redirect: null }).pipe(bodyAs(Gateway.Domain));
        assert.deepInclude(back, { redirect: null, routes: [] });
        const flagged = yield* edit({ originLock: true }).pipe(bodyAs(Gateway.Domain));
        assert.deepInclude(flagged, { originLock: true, redirect: null, routes: [] });
      }),
    );
  });

  describe("domain verification", () => {
    it.effect(
      "lets a node admin verify a claim, approve domains and set the resolvers",
      withSeed(function* ({ send, cookie, first }, { org }) {
        const port = yield* send
          .post(`/v1/units/${first.id}/ports`, cookie, {
            containerPort: 8080,
            protocol: "tcp",
            http: true,
          })
          .pipe(bodyAs(Catalog.UnitPort));
        const base = `/v1/units/${first.id}/domains`;
        const domain = yield* send
          .post(base, cookie, { portId: port.id, hostname: "internal.example.com" })
          .pipe(bodyAs(Gateway.Domain));

        const verified = yield* send.post(`${base}/${domain.id}/verify`, cookie);
        assert.strictEqual(verified.status, 200);
        const served = yield* decodeDomain(verified.json);
        assert.deepInclude(served.kind === "http" ? served.verification : {}, {
          method: "manual",
          zone: null,
        });
        assert.match(String(served.kind === "http" && served.verification.by), /^person:/u);

        const own = `/v1/orgs/${org}/domain-verification`;
        const standing = yield* send.get(own, cookie).pipe(bodyAs(Gateway.OrgDomainVerification));
        assert.deepInclude(standing, { approvedDomains: [], revision: 0 });
        assert.match(standing.zoneRecordValue, /^alloco-verify=[0-9a-f]{32}$/u);
        const listed = yield* send
          .put(own, cookie, {
            approvedDomains: ["*.Example.org.", "example.org", "example.org"],
            revision: 0,
          })
          .pipe(bodyAs(Gateway.OrgDomainVerification));
        assert.deepInclude(listed, {
          approvedDomains: ["*.example.org", "example.org"],
          revision: 1,
        });
        for (const bad of ["co.uk", "*.co.uk", "*.github.io", "ex*ample.org", "192.0.2.1"]) {
          yield* refused(send.put(own, cookie, { approvedDomains: [bad], revision: 1 }), 422);
        }
        yield* answersProblem(
          send.put(own, cookie, {
            approvedDomains: Array.from({ length: 65 }, (_, at) => `n${at}.example.org`),
            revision: 1,
          }),
          400,
        );
        const approved = yield* send
          .post(base, cookie, { portId: port.id, hostname: "shop.example.org" })
          .pipe(bodyAs(Gateway.Domain));
        assert.strictEqual(approved.kind === "http" && approved.acmeState, "active");
        assert.deepInclude(approved.kind === "http" ? approved.verification : {}, {
          method: "org_override",
          zone: "*.example.org",
          by: null,
        });
        yield* answersProblem(send.delete(`${own}/zones/example.net`, cookie), 404);

        const node = "/v1/node/gateway/domains";
        const defaults = yield* send.get(node, cookie).pipe(bodyAs(Gateway.DomainSettings));
        assert.deepStrictEqual(defaults, { dnsResolvers: ["1.1.1.1", "8.8.8.8"], revision: 1 });
        const changed = yield* send
          .put(node, cookie, { dnsResolvers: ["9.9.9.9"], revision: 1 })
          .pipe(bodyAs(Gateway.DomainSettings));
        assert.deepInclude(changed, { dnsResolvers: ["9.9.9.9"], revision: 2 });

        const other = yield* elsewhere(send, cookie);
        const joined = yield* inviteBob(
          send,
          cookie,
          Access.orgScope(other.org.id),
          Access.OWNER_ROLE_ID,
        );
        const bob = yield* signIn(send, "bob");
        yield* answersProblem(send.get(node, bob), 403);
        yield* answersProblem(
          send.put(`/v1/orgs/${other.org.id}/domain-verification`, bob, {
            approvedDomains: ["example.net"],
            revision: 0,
          }),
          403,
        );
        yield* answersProblem(send.get(own, bob), 404);

        const granted = yield* send.post("/v1/memberships", cookie, {
          personId: joined.person.id,
          scope: Access.NODE_SCOPE,
          roleId: Access.NODE_VIEWER_ROLE_ID,
        });
        assert.strictEqual(granted.status, 201);
        const read = yield* send.get(node, bob).pipe(bodyAs(Gateway.DomainSettings));
        assert.deepInclude(read, { dnsResolvers: ["9.9.9.9"], revision: 2 });
        yield* answersProblem(send.put(node, bob, { dnsResolvers: ["1.1.1.1"], revision: 2 }), 403);
      }),
    );
  });

  describe("node gateway", () => {
    it.effect(
      "admits the panel's hostname and origin from the moment it is set, until cleared",
      withAdmin(function* ({ send, cookie }, { org }) {
        const panel = { host: "panel.example.com", origin: "https://panel.example.com" };
        const setPanel = (hostname: string | null) =>
          send.put("/v1/node/gateway/panel-hostname", cookie, { hostname });
        yield* answersProblem(send("/v1/me", { cookie, host: panel.host }), 421);

        const loopback = yield* send("/v1/auth/login", {
          method: "POST",
          json: { username: ADMIN.username, password: PASSWORD },
        });
        assert.isFalse(secureOf(loopback), "plain-http loopback cannot carry a Secure cookie");
        yield* answers(setPanel(panel.host), 200);
        const behindPanel = yield* send("/v1/auth/login", {
          method: "POST",
          json: { username: ADMIN.username, password: PASSWORD },
          host: panel.host,
        });
        assert.isTrue(secureOf(behindPanel), "the panel is served over https from now on");
        yield* answers(send("/v1/me", { cookie, host: panel.host }), 200);
        yield* answers(
          send(`/v1/orgs/${org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "from-panel" },
            ...panel,
          }),
          201,
        );
        yield* answersProblem(
          send(`/v1/orgs/${org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "from-elsewhere" },
            host: panel.host,
            origin: "https://evil.test",
          }),
          403,
        );

        yield* answers(setPanel(null), 200);
        yield* answersProblem(send("/v1/me", { cookie, host: panel.host }), 421);
        yield* answersProblem(
          send(`/v1/orgs/${org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "stale" },
            origin: panel.origin,
          }),
          403,
        );
      }),
    );

    it.effect(
      "keeps an address the panel left from being claimed while a session from there may live",
      withSeed(function* ({ send, cookie, first }) {
        const setPanel = (hostname: string | null) =>
          answers(send.put("/v1/node/gateway/panel-hostname", cookie, { hostname }), 200);
        const port = yield* send
          .post(`/v1/units/${first.id}/ports`, cookie, {
            containerPort: 8080,
            protocol: "tcp",
            http: true,
          })
          .pipe(bodyAs(Catalog.UnitPort));
        const claim = (hostname: string) =>
          send.post(`/v1/units/${first.id}/domains`, cookie, { portId: port.id, hostname });

        yield* setPanel("one.example.com");
        yield* setPanel("two.example.com");
        // Saved again as it is, the panel leaves nothing.
        yield* setPanel("two.example.com");
        yield* setPanel(null);
        for (const left of ["one.example.com", "two.example.com"]) {
          const refused = yield* claim(left);
          assert.strictEqual(refused.status, 422, left);
          assert.include(yield* jsonText(refused.json), `The alloco panel was at ${left}`);
        }
        // The panel itself may go back, and leaves later than it first did.
        yield* TestClock.adjust("20 days");
        yield* setPanel("one.example.com");
        yield* setPanel("three.example.com");
        yield* TestClock.adjust("11 days");
        const again = yield* signIn(send, ADMIN.username);
        const claimLater = (hostname: string) =>
          send.post(`/v1/units/${first.id}/domains`, again, { portId: port.id, hostname });
        assert.strictEqual((yield* claimLater("one.example.com")).status, 422);
        assert.strictEqual((yield* claimLater("two.example.com")).status, 201);
      }),
    );

    it.effect(
      "shows and changes the gateway to the node admin alone",
      withAdmin(function* ({ send, cookie }, { org }) {
        const status = yield* send
          .get("/v1/node/gateway", cookie)
          .pipe(bodyAs(Gateway.GatewayStatus));
        assert.deepInclude(status, {
          panelHostname: null,
          panelDnsIntegrationId: null,
          panelOriginLock: false,
        });

        const named = yield* send
          .put("/v1/node/gateway/panel-hostname", cookie, { hostname: "panel.example.com" })
          .pipe(bodyAs(Gateway.GatewayStatus));
        assert.strictEqual(named.panelHostname, "panel.example.com");
        // An integration nobody has reads as an invalid domain, as on a claim.
        yield* answersProblem(
          send.put("/v1/node/gateway/panel-hostname", cookie, {
            hostname: "panel.example.com",
            dnsIntegrationId: MISSING_INTEGRATION,
          }),
          422,
        );
        const locked = yield* send
          .put("/v1/node/gateway/panel-hostname", cookie, {
            hostname: "panel.example.com",
            originLock: true,
          })
          .pipe(bodyAs(Gateway.GatewayStatus));
        assert.deepInclude(locked, { panelDnsIntegrationId: null, panelOriginLock: true });
        const reconciled = yield* send.post("/v1/node/gateway/reconcile", cookie);
        assert.strictEqual(reconciled.status, 200);
        const applied = yield* decodeStatus(reconciled.json);
        assert.strictEqual(applied.appliedRevision, applied.desiredRevision);

        yield* inviteBob(send, cookie, Access.orgScope(org), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        yield* answersProblem(send.get("/v1/node/gateway", bob), 403);
        yield* answersProblem(
          send.put("/v1/node/gateway/panel-hostname", bob, { hostname: null }),
          403,
        );
        yield* answersProblem(send.post("/v1/node/gateway/reconcile", bob), 403);
        const mayReconcile = (who: { readonly cookie?: string; readonly bearer?: string }) =>
          send("/v1/checks", {
            ...who,
            method: "POST",
            json: { checks: [{ action: "gateway.reconcile", targets: {} }] },
          }).pipe(
            bodyAs(Access.CheckResult),
            Effect.map(({ decisions }) => decisions.map((decision) => decision.status)),
          );
        const admins = yield* mayReconcile({ cookie });
        const owners = yield* mayReconcile({ cookie: bob });
        assert.deepStrictEqual(admins, ["allow"]);
        assert.deepStrictEqual(
          owners,
          ["deny"],
          "reconciling is its own action, never what reading the node's settings allows",
        );
      }),
    );
  });
});
