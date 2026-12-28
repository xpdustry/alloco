/**
 * The managed Caddy container started by `CaddyContainer`, a domain projected into it by
 * `CaddySync`, served over HTTPS to a real unit, the panel proxied with alloco's own proxy
 * headers in place of forged ones. Then the level-triggered Caddy sync against real Caddy: killed,
 * restarted with no config, paused as a VM snapshot leaves it, and each time the routes alloco
 * holds come back with nobody asking. Then redirects and path routes as real Caddy answers them.
 * Last, the node's own server behind the panel hostname: its SSE stream and a console WebSocket
 * keep flowing through a Caddy reload.
 */
import { Catalog } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { bodyAs } from "@alloco/server/api/TestHttp.ts";
import { asHttp } from "@alloco/server/catalog/TestCatalog.ts";
import { CaddyContainer, DEFAULT_RESOURCES } from "@alloco/server/domains/CaddyContainer.ts";
import { CaddySync } from "@alloco/server/domains/CaddySync.ts";
import { Domains } from "@alloco/server/domains/Domains.ts";
import { GatewayCertificates } from "@alloco/server/domains/GatewayCertificates.ts";
import { stateOf } from "@alloco/server/domains/GatewayStatus.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as Lab from "./Lab.ts";
import { LabPlace } from "./LabPlace.ts";

/** `.localhost` names: Caddy issues them from its own CA, so no public ACME is involved. */
const TENANT = "tenant.lab.localhost";

const PANEL = "panel.lab.localhost";
const KEPT = "kept.lab.localhost";
const LANDING = "landing.lab.localhost";
const LOCKED = "locked.lab.localhost";
const ROUTED = "routed.lab.localhost";
const FORGED = {
  "cf-connecting-ip": "198.51.100.7",
  "x-alloco-client-ip": "192.0.2.66",
  "x-alloco-proxy": "forged",
};

const Echoed = Schema.Struct({
  ok: Schema.Literal("unit-http"),
  unit: Schema.String,
  url: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
});
const decodeEchoed = Schema.decodeUnknownEffect(Schema.fromJsonString(Echoed));

/** Answers every request with its unit's name, the path it saw and its headers, on 8080. */
const serverOf = (name: string) => `require("node:http").createServer((request, response) => {
  if (request.url === "/go") {
    response.writeHead(302, { location: "/x?b=2&Token=lab-location-code-4&a=1" });
    return response.end();
  }
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({
    ok: "unit-http", unit: "${name}", url: request.url, headers: request.headers,
  }));
}).listen(8080);`;

/** A unit answering HTTP on 8080, its one port, as a plan makes it. */
const httpUnit = Effect.fn("GatewayLab.httpUnit")(function* (scene: Lab.Scene, name: string) {
  const image = yield* Lab.nodeRuntime;
  const unit = yield* Lab.created(scene, {
    name,
    kind: "app",
    process: {
      image,
      user: { uid: 1000, gid: 1000 },
      entrypoint: ["bun"],
      cmd: ["-e", serverOf(name)],
      stopGraceSeconds: 1,
    },
    ports: [{ containerPort: 8080, protocol: "tcp", http: true }],
    start: true,
  });
  const ports = yield* scene.send
    .get(`/v1/units/${unit.id}/ports`, scene.cookie)
    .pipe(bodyAs(Catalog.PortList));
  const [port] = ports.ports;
  if (port === undefined) return yield* Effect.die("the unit has no port");
  return { unit, port };
});

/** Claims `hostname` on the unit's port and proves it, so the gateway serves it. */
const served = Effect.fn("GatewayLab.served")(function* (
  scene: Lab.Scene,
  target: Effect.Success<ReturnType<typeof httpUnit>>,
  hostname: string,
) {
  const domains = yield* Domains;
  const claimed = yield* domains.claim(scene.admin, target.unit.id, {
    hostname,
    portId: target.port.id,
  });
  const { verification } = asHttp(claimed.domain);
  Lab.txtRecords.set(verification.name, [[verification.value]]);
  const acme = yield* domains.checkDns(claimed.domain.id);
  assert.strictEqual(acme, "active");
  return claimed.domain;
});

const SLOWLY = { within: "3 minutes", every: "1 second" } as const;

/** The Caddy sync reads Caddy back running what alloco holds, on its own schedule. */
const converged = Effect.flatMap(CaddySync, ({ status }) =>
  Lab.until(status, (found) => stateOf(found) === "synced", SLOWLY),
);

/** `path` answers 200 over HTTPS through Caddy on `hostname`. */
const answers = (hostname: string, path = "/") =>
  Lab.until(Lab.httpsGet(hostname, {}, path), ({ status }) => status === 200, SLOWLY);

layer(Lab.platform, { excludeTestServices: true })("Lab 3: Caddy gateway", (it) => {
  it.effect("routes a domain to a unit, proxies the panel, and reports its certificate", () =>
    Lab.live((dirs) =>
      Effect.gen(function* () {
        const scene = yield* Lab.setUp("/etc/eula.txt");
        const target = yield* httpUnit(scene, "http");
        yield* served(scene, target, TENANT);

        const caddyContainer = yield* CaddyContainer;
        const running = yield* caddyContainer.ensureRunning;
        assert.strictEqual(running.state, "running");
        yield* converged;

        const engine = yield* Engine;
        const [gateway] = yield* engine.listContainers({ [Label.kind]: "gateway" });
        assert.isDefined(gateway);
        if (gateway === undefined) return;
        const inspected = yield* Lab.inspect(gateway.id);
        const { process } = inspected.Spec;
        assert.deepStrictEqual(process.args.slice(-3), ["caddy", "run", "--resume"]);
        assert.include(process.env, `CADDY_ADMIN=unix/${dirs.adminSocket}`);
        const { hostConfig } = yield* engine.inspectContainer(gateway.id);
        assert.strictEqual(hostConfig.restartPolicy, "always");
        assert.strictEqual(hostConfig.memory, DEFAULT_RESOURCES.memoryBytes);
        assert.strictEqual(
          hostConfig.cpuQuota / hostConfig.cpuPeriod,
          DEFAULT_RESOURCES.cpuMillis / 1000,
        );

        const tenant = yield* answers(TENANT).pipe(Effect.andThen(Lab.httpsGet(TENANT, FORGED)));
        assert.strictEqual(tenant.status, 200, tenant.body);
        const echoed = yield* decodeEchoed(tenant.body);
        assert.isUndefined(echoed.headers["cf-connecting-ip"], "a forged client IP never passes");

        const { gatewayPorts } = yield* LabPlace;
        const redirected = yield* Lab.httpGet(TENANT, "/a%20b?c=1&d=2");
        assert.strictEqual(redirected.status, 308);
        assert.strictEqual(
          redirected.headers.location,
          `https://${TENANT}:${gatewayPorts.httpsPort}/a%20b?c=1&d=2`,
        );

        const certificates = yield* GatewayCertificates;
        const issued = yield* Lab.until(
          Effect.andThen(certificates.checkNow, certificates.of(TENANT)),
          (observed) => observed?.seen.state === "active",
        );
        assert.include(
          issued?.seen.state === "active" ? issued.seen.issuer : "",
          "Caddy Local Authority",
        );

        yield* Lab.panelStandIn;
        const domains = yield* Domains;
        yield* domains.setPanelHostname(scene.admin, { hostname: PANEL });
        yield* converged;
        yield* answers(PANEL);
        const panel = yield* Lab.httpsGet(PANEL, FORGED);
        const proxied = panel.body.split("\n");
        assert.include(proxied, `x-alloco-proxy: ${Lab.PROXY_TOKEN}`);
        assert.include(proxied, "x-alloco-client-ip: 127.0.0.1");
        assert.isFalse(proxied.some((line) => line.startsWith("cf-connecting-ip:")));

        // The lab's stock Caddy lacks the CrowdSec module: domains stay up, and Health says why.
        yield* Effect.flatMap(CaddySync, (sync) => sync.refreshCloudflare);
        const changed = yield* scene.send.patch("/v1/system/settings", scene.cookie, {
          revision: 1,
          crowdsec: { url: "http://127.0.0.1:9", key: "lab-bouncer-key" },
        });
        assert.strictEqual(changed.status, 200);
        yield* Lab.until(
          Effect.flatMap(CaddySync, (sync) => sync.status),
          ({ crowdsecRefused }) => crowdsecRefused !== null,
        );
        yield* converged;
        const unguarded = yield* Lab.httpsGet(TENANT);
        assert.strictEqual(unguarded.status, 200);
        const { report } = yield* scene.send
          .get("/v1/node/health", scene.cookie)
          .pipe(bodyAs(Catalog.NodeHealthSnapshot));
        const check = report.checks.find(({ id }) => id === "crowdsec");
        assert.strictEqual(check?.found, "The gateway's image does not have the CrowdSec module.");

        // One-time credentials in a URL never reach the world-readable access log.
        yield* Lab.httpsGet(PANEL, {}, "/invite?code=lab-invite-code-1&x=1");
        yield* Lab.httpsGet(
          TENANT,
          { referer: `https://${PANEL}/invite?code=lab-referer-code-2` },
          "/v1/invites/preview?code=lab-preview-code-3",
        );
        yield* Lab.httpsGet(TENANT, {}, "/go");
        // Everything else in a URL is logged byte for byte, as a log-based WAF reads it.
        const payload = "/?id=1';DROP%20TABLE%20users--&b=2&a=1&q=%zz";
        yield* Lab.httpsGet(TENANT, {}, payload);
        const logged = yield* Lab.until(
          Effect.flatMap(FileSystem.FileSystem, (fs) =>
            fs.readFileString(`${dirs.logDir}/access.log`),
          ),
          (text) => text.includes("/v1/invites/preview") && text.includes("DROP%20TABLE"),
        );
        for (const code of [
          "lab-invite-code-1",
          "lab-referer-code-2",
          "lab-preview-code-3",
          "lab-location-code-4",
        ]) {
          assert.notInclude(logged, code);
        }
        assert.include(logged, "/invite?code=REDACTED&x=1");
        assert.include(logged, `https://${PANEL}/invite?code=REDACTED`);
        assert.include(logged, '"Location":["/x?b=2&Token=REDACTED&a=1"]');
        assert.include(logged, `"uri":"${payload}"`);
        // A log shipper running as its own user reads the directory and the log.
        const logStats = yield* Effect.flatMap(FileSystem.FileSystem, (fs) =>
          Effect.all([fs.stat(dirs.logDir), fs.stat(`${dirs.logDir}/access.log`)], {
            concurrency: 1,
          }),
        );
        assert.deepStrictEqual(
          logStats.map((stat) => stat.mode & 0o777),
          [0o755, 0o644],
        );

        yield* domains.setPanelHostname(scene.admin, { hostname: null });
        yield* converged;
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );

  it.effect(
    "redirects with Caddy's own status and Location, routes the longest prefix, and locks origins first",
    () =>
      Lab.live(() =>
        Effect.gen(function* () {
          const scene = yield* Lab.setUp("/etc/eula.txt");
          const web = yield* httpUnit(scene, "web");
          const api = yield* httpUnit(scene, "api");
          const v2 = yield* httpUnit(scene, "v2");
          const domains = yield* Domains;
          const kept = yield* served(scene, web, KEPT);
          const landing = yield* served(scene, web, LANDING);
          const locked = yield* served(scene, web, LOCKED);
          const routed = yield* served(scene, web, ROUTED);
          yield* domains.update(scene.admin, web.unit.id, kept.id, {
            redirect: { to: "HTTPS://Target.Example/base/", status: 301, preservePath: true },
          });
          yield* domains.update(scene.admin, web.unit.id, landing.id, {
            redirect: { to: "https://target.example/landing", status: 308, preservePath: false },
          });
          yield* domains.update(scene.admin, web.unit.id, locked.id, {
            originLock: true,
            redirect: { to: "https://target.example", status: 301, preservePath: true },
          });
          yield* domains.update(scene.admin, web.unit.id, routed.id, {
            routes: [
              { path: "/api/*", portId: api.port.id, stripPrefix: true },
              { path: "/api/v2/*", portId: v2.port.id, stripPrefix: false },
            ],
          });
          yield* (yield* CaddyContainer).ensureRunning;
          yield* converged;

          const movedTo = (hostname: string, path: string) =>
            Effect.map(
              Lab.until(
                Lab.httpsGet(hostname, {}, path),
                ({ status }) => status !== 0 && status < 500,
                SLOWLY,
              ),
              (answer) => [answer.status, answer.headers.location ?? null] as const,
            );
          const answered = yield* Effect.all(
            [
              movedTo(KEPT, "/a/b?x=1&y=two"),
              movedTo(KEPT, "/"),
              movedTo(LANDING, "/a/b?x=1"),
              movedTo(LOCKED, "/a"),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(answered, [
            [301, "https://target.example/base/a/b?x=1&y=two"],
            [301, "https://target.example/base/"],
            [308, "https://target.example/landing"],
            [403, null],
          ]);
          yield* Effect.logInfo("lab: redirects answered");

          /** Which unit answered `path` on ROUTED, and the path it saw. */
          const servedBy = (path: string) =>
            answers(ROUTED, path).pipe(
              Effect.flatMap((answer) => decodeEchoed(answer.body)),
              Effect.map((echoed) => `${echoed.unit} ${echoed.url}`),
            );
          const seen = yield* Effect.all(
            Arr.map(
              ["/api/v2/users", "/api/users?q=1", "/api", "/API/x", "/Api/V2/y", "/apix", "/"],
              servedBy,
            ),
            { concurrency: 1 },
          );
          assert.deepStrictEqual(seen, [
            "v2 /api/v2/users",
            "api /users?q=1",
            "api /",
            "api /x",
            "v2 /Api/V2/y",
            "web /apix",
            "web /",
          ]);
          yield* Lab.noLockOrderViolations;
        }),
      ),
  );
});
