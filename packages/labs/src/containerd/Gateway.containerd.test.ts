/**
 * The managed Caddy container started by `CaddyContainer`, a domain projected into it by
 * `CaddySync`, served over HTTPS to a real unit, the panel proxied with alloco's own proxy
 * headers in place of forged ones. Then the level-triggered Caddy sync against real Caddy: killed,
 * restarted with no config, paused as a VM snapshot leaves it, and each time the routes alloco
 * holds come back with nobody asking. Then redirects and path routes as real Caddy answers them.
 * Last, the node's own server behind the panel hostname: its SSE stream and a console WebSocket
 * keep flowing through a Caddy reload.
 */
import { Catalog, Console, type Ids, SESSION_COOKIE } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import { asHttp } from "@alloco/server/catalog/TestCatalog.ts";
import { CaddyContainer, DEFAULT_RESOURCES } from "@alloco/server/domains/CaddyContainer.ts";
import { CaddySync } from "@alloco/server/domains/CaddySync.ts";
import { GatewayCertificates } from "@alloco/server/domains/Certificates.ts";
import { Domains } from "@alloco/server/domains/DomainService.ts";
import { stateOf } from "@alloco/server/domains/GatewayStatus.ts";
import { NodeProbe } from "@alloco/server/system/NodeProbe.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as TestNode from "#TestNode.ts";

import * as Lab from "./Lab.ts";
import { LabPlace } from "./LabPlace.ts";

/** `.localhost` names: Caddy issues them from its own CA, so no public ACME is involved. */
const TENANT = "tenant.lab.localhost";
const MOVED = "moved.lab.localhost";
const PAUSED = "paused.lab.localhost";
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

/** A request header Caddy sets before the proxy: the echoing unit shows whether its route ran it. */
const OVERLAY = `{"handlers": [{"handler": "headers", "request": {"set": {"X-Lab-Overlay": ["on"]}}}]}`;
/** Valid JSON, passing alloco's check, naming a handler module this Caddy does not have. */
const REFUSED_OVERLAY = `{"handlers": [{"handler": "lab_no_such_module"}]}`;

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}
class Refused extends Schema.TaggedError<Refused>()("Refused", { detail: Schema.String }) {}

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
  const ports = yield* scene
    .send(`/v1/units/${unit.id}/ports`, { cookie: scene.cookie })
    .pipe(Effect.flatMap((sent) => as(Catalog.PortList)(sent.json)));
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

/** `hostname` answers over HTTPS through Caddy, from the unit. */
const answers = (hostname: string) =>
  Lab.eventually(
    Lab.httpsGet(hostname).pipe(
      Effect.filterOrElse(
        (answer) => answer.status === 200,
        (answer) => NotYet.make({ detail: `${hostname}: ${answer.status} ${answer.body}` }),
      ),
    ),
    { within: "3 minutes", every: "1 second" },
  );

/** The Caddy sync reads Caddy back running what alloco holds, on its own schedule. */
const converged = Effect.flatMap(CaddySync, (caddySync) =>
  Lab.eventually(
    caddySync.status.pipe(
      Effect.filterOrElse(
        (status) => stateOf(status) === "synced",
        (status) =>
          NotYet.make({
            detail: `${stateOf(status)}: ${status.lastError?.detail ?? "no error"}`,
          }),
      ),
    ),
    { within: "3 minutes", every: "1 second" },
  ),
);

/** `path` answers 200 over HTTPS through Caddy on `hostname`. */
const answersAt = (hostname: string, path: string) =>
  Lab.eventually(
    Lab.httpsGet(hostname, {}, path).pipe(
      Effect.filterOrElse(
        (answer) => answer.status === 200,
        (answer) => NotYet.make({ detail: `${hostname}${path}: ${answer.status} ${answer.body}` }),
      ),
    ),
    { within: "3 minutes", every: "1 second" },
  );

/** Waits for a frame matching `matches` in `stream`, past its first `from` characters. */
const heard = (
  stream: Lab.Streaming,
  from: number,
  matches: (frame: string) => boolean,
  what: string,
) =>
  Lab.eventually(
    Effect.suspend(() =>
      Arr.some(Str.split(stream.text().slice(from), "\n\n"), matches)
        ? Effect.void
        : NotYet.make({ detail: `${what}: the stream ${stream.ended() ?? "is open"}` }),
    ),
    { within: "30 seconds" },
  );

/** Renames the unit over `/v1`, then hears its `resource.changed` on `events`. */
const renamedOver = Effect.fn("GatewayLab.renamedOver")(function* (
  scene: Lab.Scene,
  events: Lab.Streaming,
  unitId: Ids.UnitId,
  name: string,
) {
  const from = events.text().length;
  const unit = yield* TestNode.edited(scene, unitId, { name });
  yield* heard(
    events,
    from,
    (frame) =>
      Str.includes("event: resource.changed")(frame) &&
      Str.includes(`"resourceId":"${unitId}"`)(frame) &&
      Str.includes(`"revision":${unit.revision}`)(frame),
    `${name} announced`,
  );
});

interface ConsoleSocket {
  readonly socket: WebSocket;
  readonly frames: () => ReadonlyArray<Console.ConsoleServerFrame>;
  /** How the socket closed, once it did. */
  readonly closed: () => string | undefined;
}

const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(Console.ConsoleServerFrame));

/** The unit's console WebSocket, `wss://` through Caddy on the panel hostname as the panel opens it. */
const consoleThroughCaddy = (unitId: Ids.UnitId, cookie: string) =>
  Effect.acquireRelease(
    Effect.flatMap(LabPlace, ({ gatewayPorts }) =>
      Effect.callback<ConsoleSocket, Refused>((resume) => {
        const frames: Array<Console.ConsoleServerFrame> = [];
        let closed: string | undefined;
        const socket = new WebSocket(
          `wss://127.0.0.1:${gatewayPorts.httpsPort}/v1/units/${unitId}/console`,
          {
            tls: { serverName: PANEL, rejectUnauthorized: false },
            headers: {
              host: PANEL,
              origin: `https://${PANEL}`,
              cookie: `${SESSION_COOKIE}=${cookie}`,
            },
          },
        );
        socket.addEventListener("message", ({ data }) => {
          if (typeof data !== "string") return;
          const frame = decodeFrame(data);
          if (Option.isSome(frame)) frames.push(frame.value);
        });
        socket.addEventListener("close", ({ code, reason }) => {
          closed = `closed ${code} ${reason}`;
        });
        socket.addEventListener("error", (error) =>
          resume(Refused.make({ detail: error.message })),
        );
        socket.addEventListener("open", () =>
          resume(Effect.succeed({ socket, frames: () => frames, closed: () => closed })),
        );
        return Effect.sync(() => socket.terminate());
      }),
    ),
    ({ socket }) => Effect.sync(() => socket.terminate()),
  );

/** `line` sent as a command frame over the socket, and the echo server's answer read back on it. */
const echoesOver = Effect.fn("GatewayLab.echoesOver")(function* (
  opened: ConsoleSocket,
  line: string,
) {
  const from = opened.frames().length;
  const frame = yield* Lab.encodeJson({ type: "command", line });
  yield* Effect.sync(() => opened.socket.send(frame));
  yield* Lab.eventually(
    Effect.suspend(() =>
      Arr.some(
        opened.frames().slice(from),
        (said) => said.type === "line" && said.text === `echo:${line}`,
      )
        ? Effect.void
        : NotYet.make({ detail: `echo:${line}: the console ${opened.closed() ?? "is open"}` }),
    ),
    { within: "30 seconds" },
  );
});

const gatewayId = Effect.gen(function* () {
  const engine = yield* Engine;
  const [gateway] = yield* engine.listContainers({ [Label.kind]: "gateway" });
  if (gateway === undefined) return yield* Effect.die("no gateway container");
  return gateway.id;
});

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
        const { process, linux } = inspected.Spec;
        assert.deepStrictEqual(process.capabilities?.bounding, ["CAP_NET_BIND_SERVICE"]);
        assert.isFalse(linux.namespaces.some(({ type }) => type === "network"));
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
        const issued = yield* Lab.eventually(
          certificates.checkNow.pipe(
            Effect.andThen(certificates.of(TENANT)),
            Effect.filterOrElse(
              (observed) => observed?.seen.state === "active",
              (observed) => NotYet.make({ detail: observed?.seen.state ?? "not looked at" }),
            ),
          ),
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
        const logged = yield* Lab.eventually(
          Effect.flatMap(FileSystem.FileSystem, (fs) =>
            fs.readFileString(`${dirs.logDir}/access.log`),
          ).pipe(
            Effect.filterOrElse(
              (text) => text.includes("/v1/invites/preview") && text.includes("DROP%20TABLE"),
              () => NotYet.make({ detail: "the requests are not logged yet" }),
            ),
          ),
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
        yield* caddyContainer.stop;
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );

  it.effect(
    "runs the operator's overlay on tenant routes only, and serves without one Caddy refuses",
    () =>
      Lab.live((dirs) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const scene = yield* Lab.setUp("/etc/eula.txt");
          const target = yield* httpUnit(scene, "http");
          yield* served(scene, target, TENANT);
          yield* Lab.panelStandIn;
          yield* (yield* Domains).setPanelHostname(scene.admin, { hostname: PANEL });
          yield* (yield* CaddyContainer).ensureRunning;
          yield* converged;
          yield* answers(TENANT);
          const caddySync = yield* CaddySync;
          const overlaid = (status: Effect.Success<typeof caddySync.status>) =>
            `${status.overlay.state}: ${status.overlay.detail ?? ""}`;

          yield* fs.writeFileString(dirs.overlayFile, OVERLAY);
          const applied = yield* caddySync.resync;
          assert.strictEqual(applied.overlay.state, "applied", overlaid(applied));
          const tenant = yield* Lab.httpsGet(TENANT);
          const echoed = yield* decodeEchoed(tenant.body);
          assert.strictEqual(echoed.headers["x-lab-overlay"], "on", "the tenant's route runs it");
          const panel = yield* Lab.httpsGet(PANEL);
          assert.isFalse(
            panel.body.split("\n").some((line) => line.startsWith("x-lab-overlay:")),
            "the panel's route never does",
          );

          // Caddy keeps the bare config on disk: restarted, it resumes that, and the node puts
          // the overlay back on top.
          const engine = yield* Engine;
          const [gateway] = yield* engine.listContainers({ [Label.kind]: "gateway" });
          if (gateway === undefined) return yield* Effect.die("no gateway container");
          const autosaved = yield* Lab.exec(gateway.id, ["cat", "/config/caddy/autosave.json"]);
          assert.include(autosaved, TENANT);
          assert.notInclude(autosaved, "X-Lab-Overlay");
          assert.notInclude(autosaved, "persist");
          yield* Lab.kill(gateway.id);
          yield* Lab.eventually(
            Lab.logsOf(gateway.id).pipe(
              Effect.filterOrElse(
                (logs) => logs.includes("resuming from last configuration"),
                () => NotYet.make({ detail: "Caddy has not resumed" }),
              ),
            ),
          );
          yield* Lab.eventually(
            Effect.flatMap(Lab.httpsGet(TENANT), (answer) =>
              Effect.flatMap(decodeEchoed(answer.body), (back) =>
                back.headers["x-lab-overlay"] === "on"
                  ? Effect.void
                  : NotYet.make({ detail: "the overlay is not back on the tenant's route" }),
              ),
            ),
            { within: "2 minutes", every: "1 second" },
          );
          const back = yield* caddySync.status;
          assert.strictEqual(back.overlay.state, "applied", overlaid(back));

          // Fine as JSON, refused by Caddy: the bare config serves, and Node › Health says why.
          yield* fs.writeFileString(dirs.overlayFile, REFUSED_OVERLAY);
          const refused = yield* caddySync.resync;
          assert.strictEqual(stateOf(refused), "synced", refused.lastError?.detail ?? "");
          assert.strictEqual(refused.overlay.state, "refused", overlaid(refused));
          assert.include(refused.overlay.detail ?? "", "Caddy refused it");
          const bare = yield* decodeEchoed((yield* Lab.httpsGet(TENANT)).body);
          assert.isUndefined(bare.headers["x-lab-overlay"]);
          yield* answers(PANEL);
          const report = yield* (yield* NodeProbe).runSystem;
          const check = Arr.findFirst(report.checks, (found) => found.id === "gateway-overlay");
          assert.strictEqual(Option.getOrUndefined(check)?.status, "degraded");

          yield* fs.remove(dirs.overlayFile);
          const removed = yield* caddySync.resync;
          assert.strictEqual(removed.overlay.state, "none", overlaid(removed));
          yield* (yield* Domains).setPanelHostname(scene.admin, { hostname: null });
          yield* converged;
          yield* (yield* CaddyContainer).stop;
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
            Lab.eventually(
              Lab.httpsGet(hostname, {}, path).pipe(
                Effect.filterOrElse(
                  (answer) => answer.status !== 0 && answer.status < 500,
                  (answer) => NotYet.make({ detail: `${hostname}${path}: ${answer.status}` }),
                ),
                Effect.map((answer) => [answer.status, answer.headers.location ?? null] as const),
              ),
              { within: "3 minutes", every: "1 second" },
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
            answersAt(ROUTED, path).pipe(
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
          yield* (yield* CaddyContainer).stop;
          yield* Lab.noLockOrderViolations;
        }),
      ),
  );

  /** A node serving TENANT from a real unit, the gateway running and read back. */
  const servingNode = Effect.gen(function* () {
    const scene = yield* Lab.setUp("/etc/eula.txt");
    const target = yield* httpUnit(scene, "http");
    const claimed = yield* served(scene, target, TENANT);
    yield* (yield* CaddyContainer).ensureRunning;
    yield* converged;
    yield* answers(TENANT);
    yield* Effect.logInfo("lab: serving");
    return { scene, target, claimed };
  });

  it.effect("converges with nobody asking after Caddy is killed, restarted empty, or paused", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const { scene, target } = yield* servingNode;
        const caddyContainer = yield* CaddyContainer;
        // Killed: alloco starts it again, and a change made meanwhile lands.
        yield* Effect.flatMap(gatewayId, Lab.kill);
        yield* served(scene, target, MOVED);
        yield* converged;
        yield* answers(MOVED);
        yield* Effect.logInfo("lab: back after a kill");
        // Restarted with no config at all: its autosave gone, nobody resyncs by hand.
        const emptied = yield* gatewayId;
        yield* Lab.exec(emptied, ["rm", "-f", "/config/caddy/autosave.json"]);
        yield* Lab.kill(emptied);
        yield* converged;
        yield* answers(TENANT);
        yield* answers(MOVED);
        yield* Effect.logInfo("lab: back after an empty restart");
        // Paused as a VM snapshot leaves it: unpaused, and what changed meanwhile lands.
        yield* Effect.flatMap(gatewayId, Lab.pause);
        yield* Lab.eventually(
          caddyContainer.status.pipe(
            Effect.filterOrElse(
              (status) => status.state === "paused",
              (status) => NotYet.make({ detail: status.state }),
            ),
          ),
        );
        yield* served(scene, target, PAUSED);
        yield* Lab.eventually(
          caddyContainer.status.pipe(
            Effect.filterOrElse(
              (status) => status.state === "running",
              (status) => NotYet.make({ detail: status.state }),
            ),
          ),
          { within: "2 minutes", every: "1 second" },
        );
        yield* Effect.logInfo("lab: unpaused");
        yield* converged;
        yield* answers(PAUSED);
        yield* answers(TENANT);
        yield* caddyContainer.stop;
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );

  it.effect(
    "keeps the node's SSE stream and console WebSocket flowing through a Caddy reload",
    () =>
      Lab.live(() =>
        Effect.gen(function* () {
          const scene = yield* Lab.setUp("/etc/eula.txt");
          const echo = yield* Lab.created(scene, Lab.echoGame(scene));
          yield* Lab.ask(echo.id, "attached", "echo:attached");
          const target = yield* httpUnit(scene, "http");
          yield* Lab.panelServer;
          const domains = yield* Domains;
          yield* domains.setPanelHostname(scene.admin, { hostname: PANEL });
          const caddyContainer = yield* CaddyContainer;
          yield* caddyContainer.ensureRunning;
          yield* converged;
          yield* answersAt(PANEL, "/v1/live");

          const events = yield* Lab.httpsStream(
            PANEL,
            `/v1/events?scope=project:${scene.project.id}`,
            { cookie: `${SESSION_COOKIE}=${scene.cookie}` },
          );
          assert.strictEqual(events.status, 200);
          yield* heard(events, 0, Str.startsWith(": open"), "the stream opened");
          const opened = yield* consoleThroughCaddy(echo.id, scene.cookie);
          yield* Lab.eventually(
            Effect.suspend(() =>
              Arr.some(opened.frames(), (frame) => frame.type === "ready")
                ? Effect.void
                : NotYet.make({ detail: opened.closed() ?? "no ready frame yet" }),
            ),
          );
          yield* echoesOver(opened, "before-reload");
          yield* renamedOver(scene, events, echo.id, "echo-before");

          // A tenant domain claimed and proven: Caddy loads a new config while both stay open.
          yield* served(scene, target, TENANT);
          yield* converged;
          yield* answers(TENANT);
          yield* Effect.logInfo("lab: reloaded");

          assert.isUndefined(events.ended(), "the SSE stream outlived the reload");
          assert.isUndefined(opened.closed(), "the console WebSocket outlived the reload");
          yield* echoesOver(opened, "after-reload");
          yield* renamedOver(scene, events, echo.id, "echo-after");
          assert.isUndefined(events.ended());
          assert.isUndefined(opened.closed());

          yield* domains.setPanelHostname(scene.admin, { hostname: null });
          yield* converged;
          yield* caddyContainer.stop;
          yield* Lab.noLockOrderViolations;
        }),
      ),
  );
});
