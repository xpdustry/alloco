import { Access, Catalog, Gateway } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  elsewhere,
  harness,
  inviteBob,
  jsonText,
  PASSWORD,
  refused,
  seed,
  type Sent,
  sessionOf,
  signIn,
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
    it.effect("stores a credential write-only, updates, deletes, and hides other orgs", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const base = `/v1/orgs/${org}/integrations`;
          const made = yield* send(base, {
            method: "POST",
            cookie,
            json: { name: "dns", kind: "cloudflare", address: "example.com", credential: TOKEN },
          });
          assert.strictEqual(made.status, 201);
          yield* expectSecretless(made.json);
          const integration = yield* decodeIntegration(made.json);
          assert.isTrue(integration.hasCredential);

          const listed = yield* send(base, { cookie });
          yield* expectSecretless(listed.json);
          const list = yield* as(Gateway.IntegrationList)(listed.json);
          assert.deepStrictEqual(
            list.integrations.map((one) => one.id),
            [integration.id],
          );

          const renamed = yield* send(`${base}/${integration.id}`, {
            method: "PATCH",
            cookie,
            json: { revision: integration.revision, name: "dns-2", credential: `${TOKEN}-new` },
          });
          assert.strictEqual(renamed.status, 200);
          yield* expectSecretless(renamed.json);
          assert.strictEqual((yield* decodeIntegration(renamed.json)).name, "dns-2");
          yield* refused(
            send(`${base}/${integration.id}`, {
              method: "PATCH",
              cookie,
              json: { revision: integration.revision, name: "stale" },
            }),
            409,
          );

          const other = yield* elsewhere(send, cookie);
          yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
          const bob = yield* signIn(send, "bob");
          yield* answersProblem(send(base, { cookie: bob }), 404);
          const hidden = yield* send(`${base}/${integration.id}`, {
            method: "DELETE",
            cookie: bob,
          });
          yield* answersProblem(Effect.succeed(hidden), 404);

          yield* answers(send(`${base}/${integration.id}`, { method: "DELETE", cookie }), 204);
          const after = yield* send(base, { cookie }).pipe(
            Effect.flatMap((sent) => as(Gateway.IntegrationList)(sent.json)),
          );
          assert.deepStrictEqual(after.integrations, []);
        }),
      ),
    );
  });

  describe("domains", () => {
    it.effect("claims, updates, retries and releases a unit's domain; strangers see none", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { first } = yield* seed(send, cookie, org);
          const port = yield* send(`/v1/units/${first.id}/ports`, {
            method: "POST",
            cookie,
            json: { containerPort: 8080, protocol: "tcp", http: true },
          }).pipe(Effect.flatMap((sent) => as(Catalog.UnitPort)(sent.json)));
          const base = `/v1/units/${first.id}/domains`;
          const claimed = yield* send(base, {
            method: "POST",
            cookie,
            json: { portId: port.id, hostname: "play.example.com" },
          });
          assert.strictEqual(claimed.status, 201);
          const domain = yield* decodeDomain(claimed.json);
          assert.strictEqual(domain.kind === "http" && domain.acmeState, "waiting_for_dns");
          yield* refused(
            send(base, { method: "POST", cookie, json: { portId: port.id, hostname: "10.0.0.1" } }),
            422,
          );

          const locked = yield* send(`${base}/${domain.id}`, {
            method: "PATCH",
            cookie,
            json: { originLock: true },
          }).pipe(Effect.flatMap((sent) => decodeDomain(sent.json)));
          assert.isTrue(locked.kind === "http" && locked.originLock);
          const retried = yield* send(`${base}/${domain.id}/retry`, { method: "POST", cookie });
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
          const hidden = yield* send(base, { cookie: bob });
          yield* answersProblem(Effect.succeed(hidden), 404);
          assert.deepInclude(hidden.json, { id: first.id });

          const listed = yield* send(base, { cookie }).pipe(
            Effect.flatMap((sent) => as(Gateway.DomainList)(sent.json)),
          );
          assert.deepStrictEqual(
            listed.domains.map((one) => one.hostname),
            ["play.example.com"],
          );
          yield* answers(send(`${base}/${domain.id}`, { method: "DELETE", cookie }), 204);
          yield* answersProblem(
            send(`${base}/${domain.id}/retry`, { method: "POST", cookie }),
            404,
          );
        }),
      ),
    );
  });

  describe("domain routing", () => {
    it.effect(
      "redirects or routes paths to the organisation's ports, pointing at the field it refuses",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { first, second } = yield* seed(send, cookie, org);
            const httpPort = (unit: string) =>
              send(`/v1/units/${unit}/ports`, {
                method: "POST",
                cookie,
                json: { containerPort: 8080, protocol: "tcp", http: true },
              }).pipe(Effect.flatMap((sent) => as(Catalog.UnitPort)(sent.json)));
            const web = yield* httpPort(first.id);
            const api = yield* httpPort(second.id);
            const base = `/v1/units/${first.id}/domains`;

            const plain = yield* send(base, {
              method: "POST",
              cookie,
              json: { portId: web.id, hostname: "plain.example.com" },
            }).pipe(Effect.flatMap((sent) => decodeDomain(sent.json)));
            assert.deepInclude(plain, { redirect: null, routes: [] });

            const claimed = yield* send(base, {
              method: "POST",
              cookie,
              json: {
                portId: web.id,
                hostname: "app.example.com",
                routes: [{ path: "/api/*", portId: api.id, stripPrefix: true }],
              },
            });
            assert.strictEqual(claimed.status, 201);
            const routed = yield* decodeDomain(claimed.json);
            assert.deepInclude(routed, {
              redirect: null,
              routes: [{ path: "/api/*", portId: api.id, unitId: second.id, stripPrefix: true }],
            });
            const targetDomains = send(`/v1/units/${second.id}/domains`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Gateway.DomainList)(sent.json)),
            );
            const target = yield* targetDomains;
            assert.deepStrictEqual(target.domains, []);
            assert.deepStrictEqual(target.routedPortIds, [api.id]);

            const edit = (json: unknown) =>
              send(`${base}/${routed.id}`, { method: "PATCH", cookie, json });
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

            const redirected = yield* edit({ redirect, routes: [] }).pipe(
              Effect.flatMap((sent) => decodeDomain(sent.json)),
            );
            assert.deepInclude(redirected, { redirect, routes: [] });
            assert.deepStrictEqual((yield* targetDomains).routedPortIds, []);
            const canonical = yield* edit({
              redirect: { ...redirect, to: "HTTPS://WWW.Example.com:443" },
            }).pipe(Effect.flatMap((sent) => decodeDomain(sent.json)));
            assert.deepInclude(canonical, { redirect, routes: [] }, "kept as browsers read it");
            const back = yield* edit({ redirect: null }).pipe(
              Effect.flatMap((sent) => decodeDomain(sent.json)),
            );
            assert.deepInclude(back, { redirect: null, routes: [] });
            const flagged = yield* edit({ originLock: true }).pipe(
              Effect.flatMap((sent) => decodeDomain(sent.json)),
            );
            assert.deepInclude(flagged, { originLock: true, redirect: null, routes: [] });
          }),
        ),
    );
  });

  describe("domain verification", () => {
    it.effect("lets a node admin verify a claim, approve domains and set the resolvers", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { first } = yield* seed(send, cookie, org);
          const port = yield* send(`/v1/units/${first.id}/ports`, {
            method: "POST",
            cookie,
            json: { containerPort: 8080, protocol: "tcp", http: true },
          }).pipe(Effect.flatMap((sent) => as(Catalog.UnitPort)(sent.json)));
          const base = `/v1/units/${first.id}/domains`;
          const domain = yield* send(base, {
            method: "POST",
            cookie,
            json: { portId: port.id, hostname: "internal.example.com" },
          }).pipe(Effect.flatMap((sent) => decodeDomain(sent.json)));

          const verified = yield* send(`${base}/${domain.id}/verify`, { method: "POST", cookie });
          assert.strictEqual(verified.status, 200);
          const served = yield* decodeDomain(verified.json);
          assert.deepInclude(served.kind === "http" ? served.verification : {}, {
            method: "manual",
            zone: null,
          });
          assert.match(String(served.kind === "http" && served.verification.by), /^person:/u);

          const own = `/v1/orgs/${org}/domain-verification`;
          const decodeOrg = as(Gateway.OrgDomainVerification);
          const standing = yield* send(own, { cookie }).pipe(
            Effect.flatMap((sent) => decodeOrg(sent.json)),
          );
          assert.deepInclude(standing, { approvedDomains: [], revision: 0 });
          assert.match(standing.zoneRecordValue, /^alloco-verify=[0-9a-f]{32}$/u);
          const listed = yield* send(own, {
            method: "PUT",
            cookie,
            json: {
              approvedDomains: ["*.Example.org.", "example.org", "example.org"],
              revision: 0,
            },
          }).pipe(Effect.flatMap((sent) => decodeOrg(sent.json)));
          assert.deepInclude(listed, {
            approvedDomains: ["*.example.org", "example.org"],
            revision: 1,
          });
          for (const bad of ["co.uk", "*.co.uk", "*.github.io", "ex*ample.org", "192.0.2.1"]) {
            yield* refused(
              send(own, { method: "PUT", cookie, json: { approvedDomains: [bad], revision: 1 } }),
              422,
            );
          }
          yield* answersProblem(
            send(own, {
              method: "PUT",
              cookie,
              json: {
                approvedDomains: Array.from({ length: 65 }, (_, at) => `n${at}.example.org`),
                revision: 1,
              },
            }),
            400,
          );
          const approved = yield* send(base, {
            method: "POST",
            cookie,
            json: { portId: port.id, hostname: "shop.example.org" },
          }).pipe(Effect.flatMap((sent) => decodeDomain(sent.json)));
          assert.strictEqual(approved.kind === "http" && approved.acmeState, "active");
          assert.deepInclude(approved.kind === "http" ? approved.verification : {}, {
            method: "org_override",
            zone: "*.example.org",
            by: null,
          });
          yield* answersProblem(
            send(`${own}/zones/example.net`, { method: "DELETE", cookie }),
            404,
          );

          const node = "/v1/node/gateway/domains";
          const decodeSettings = as(Gateway.DomainSettings);
          const defaults = yield* send(node, { cookie }).pipe(
            Effect.flatMap((sent) => decodeSettings(sent.json)),
          );
          assert.deepStrictEqual(defaults, { dnsResolvers: ["1.1.1.1", "8.8.8.8"], revision: 1 });
          const changed = yield* send(node, {
            method: "PUT",
            cookie,
            json: { dnsResolvers: ["9.9.9.9"], revision: 1 },
          }).pipe(Effect.flatMap((sent) => decodeSettings(sent.json)));
          assert.deepInclude(changed, { dnsResolvers: ["9.9.9.9"], revision: 2 });

          const other = yield* elsewhere(send, cookie);
          const joined = yield* inviteBob(
            send,
            cookie,
            Access.orgScope(other.org.id),
            Access.OWNER_ROLE_ID,
          );
          const bob = yield* signIn(send, "bob");
          yield* answersProblem(send(node, { cookie: bob }), 403);
          yield* answersProblem(
            send(`/v1/orgs/${other.org.id}/domain-verification`, {
              method: "PUT",
              cookie: bob,
              json: { approvedDomains: ["example.net"], revision: 0 },
            }),
            403,
          );
          yield* answersProblem(send(own, { cookie: bob }), 404);

          const granted = yield* send("/v1/memberships", {
            method: "POST",
            cookie,
            json: {
              personId: joined.person.id,
              scope: Access.NODE_SCOPE,
              roleId: Access.NODE_VIEWER_ROLE_ID,
            },
          });
          assert.strictEqual(granted.status, 201);
          const read = yield* send(node, { cookie: bob }).pipe(
            Effect.flatMap((sent) => decodeSettings(sent.json)),
          );
          assert.deepInclude(read, { dnsResolvers: ["9.9.9.9"], revision: 2 });
          yield* answersProblem(
            send(node, {
              method: "PUT",
              cookie: bob,
              json: { dnsResolvers: ["1.1.1.1"], revision: 2 },
            }),
            403,
          );
        }),
      ),
    );
  });

  describe("node gateway", () => {
    it.effect(
      "admits the panel's hostname and origin from the moment it is set, until cleared",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const panel = { host: "panel.example.com", origin: "https://panel.example.com" };
            const setPanel = (hostname: string | null) =>
              send("/v1/node/gateway/panel-hostname", {
                method: "PUT",
                cookie,
                json: { hostname },
              });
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
        ),
    );

    it.effect("shows and changes the gateway to the node admin alone", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const status = yield* send("/v1/node/gateway", { cookie }).pipe(
            Effect.flatMap((sent) => decodeStatus(sent.json)),
          );
          assert.deepInclude(status, {
            panelHostname: null,
            panelDnsIntegrationId: null,
            panelOriginLock: false,
          });

          const named = yield* send("/v1/node/gateway/panel-hostname", {
            method: "PUT",
            cookie,
            json: { hostname: "panel.example.com" },
          }).pipe(Effect.flatMap((sent) => decodeStatus(sent.json)));
          assert.strictEqual(named.panelHostname, "panel.example.com");
          // An integration nobody has reads as an invalid domain, as on a claim.
          yield* answersProblem(
            send("/v1/node/gateway/panel-hostname", {
              method: "PUT",
              cookie,
              json: { hostname: "panel.example.com", dnsIntegrationId: MISSING_INTEGRATION },
            }),
            422,
          );
          const locked = yield* send("/v1/node/gateway/panel-hostname", {
            method: "PUT",
            cookie,
            json: { hostname: "panel.example.com", originLock: true },
          }).pipe(Effect.flatMap((sent) => decodeStatus(sent.json)));
          assert.deepInclude(locked, { panelDnsIntegrationId: null, panelOriginLock: true });
          const reconciled = yield* send("/v1/node/gateway/reconcile", { method: "POST", cookie });
          assert.strictEqual(reconciled.status, 200);
          const applied = yield* decodeStatus(reconciled.json);
          assert.strictEqual(applied.appliedRevision, applied.desiredRevision);

          yield* inviteBob(send, cookie, Access.orgScope(org), Access.OWNER_ROLE_ID);
          const bob = yield* signIn(send, "bob");
          yield* answersProblem(send("/v1/node/gateway", { cookie: bob }), 403);
          yield* answersProblem(
            send("/v1/node/gateway/panel-hostname", {
              method: "PUT",
              cookie: bob,
              json: { hostname: null },
            }),
            403,
          );
          yield* answersProblem(
            send("/v1/node/gateway/reconcile", { method: "POST", cookie: bob }),
            403,
          );
          const mayReconcile = (who: { readonly cookie?: string; readonly bearer?: string }) =>
            send("/v1/checks", {
              ...who,
              method: "POST",
              json: { checks: [{ action: "gateway.reconcile", targets: {} }] },
            }).pipe(
              Effect.flatMap((sent) => as(Access.CheckResult)(sent.json)),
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
      ),
    );
  });
});
