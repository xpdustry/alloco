import { Access, Catalog, Gateway } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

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
          assert.strictEqual((yield* decodeDomain(retried.json)).id, domain.id);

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
        }),
      ),
    );
  });
});
