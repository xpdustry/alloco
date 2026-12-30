/**
 * Real Caddy keeps serving a route alloco dropped while its admin socket answers nothing. The
 * deleted server's address must not go to the next server, in another organisation, until Caddy
 * is read back running without it; then it does, on a `/24` whose old bridge went first.
 * A path route goes with the port it targets the same way: fenced until Caddy lets go of it.
 */
import * as NodeNet from "node:net";

import { Catalog, type Ids } from "@alloco/contract";
import { Organisations } from "@alloco/server/access/Organisations.ts";
import { BUDGET } from "@alloco/server/access/TestAccess.ts";
import { as, bodyAs } from "@alloco/server/api/TestHttp.ts";
import { asHttp } from "@alloco/server/catalog/TestCatalog.ts";
import { CaddyContainer } from "@alloco/server/domains/CaddyContainer.ts";
import { CaddySync } from "@alloco/server/domains/CaddySync.ts";
import { Domains } from "@alloco/server/domains/Domains.ts";
import { stateOf } from "@alloco/server/domains/GatewayStatus.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestNode from "#TestNode.ts";

import * as Lab from "./Lab.ts";

const OLD = "fence-old.lab.localhost";

/** Answers every request with `server:<name>`, on 8080. */
const serverOf = (name: string) =>
  `require("node:http").createServer((q, r) => r.end("server:${name}")).listen(8080);`;

type Node = Effect.Success<ReturnType<typeof TestNode.signedIn>>;

const projectIn = Effect.fn("FenceLab.projectIn")(function* (
  node: Node,
  org: Ids.OrgId,
  name: string,
) {
  const sent = yield* node.send.post(`/api/orgs/${org}/projects`, node.cookie, { name });
  assert.strictEqual(sent.status, 201);
  return yield* as(Catalog.Project)(sent.json);
});

/** A started server answering HTTP on 8080 in `project`, and its one port. */
const httpUnit = Effect.fn("FenceLab.httpUnit")(function* (
  node: Node,
  project: Ids.ProjectId,
  name: string,
) {
  const image = yield* Lab.nodeRuntime;
  const unit = yield* TestNode.created(
    node,
    {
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
    },
    project,
  );
  const ports = yield* node.send
    .get(`/api/units/${unit.id}/ports`, node.cookie)
    .pipe(bodyAs(Catalog.PortList));
  const [port] = ports.ports;
  if (port === undefined) return yield* Effect.die("the unit has no port");
  return { unit, port };
});

const deleted = Effect.fn("FenceLab.deleted")(function* (node: Node, path: string) {
  const sent = yield* node.send.delete(path, node.cookie);
  if (sent.status === 202) {
    const accepted = yield* TestNode.decodeAccepted(sent.json);
    yield* TestNode.done(accepted.operationId);
    return;
  }
  assert.strictEqual(sent.status, 204, `${path}: ${sent.status}`);
});

/** What answers `hostname` over HTTPS through Caddy now: its body, or why nothing did. */
const reached = (hostname: string, path = "/") =>
  Lab.httpsGet(hostname, {}, path).pipe(
    Effect.map((answer) => `${answer.status} ${answer.body}`),
    Effect.catch((error) => Effect.succeed(`no answer: ${error.message}`)),
  );

/** Waits until `path` on `hostname` answers `wanted`. */
const reachedAs = (hostname: string, path: string, wanted: string) =>
  Lab.until(reached(hostname, path), (body) => body === wanted, {
    within: "3 minutes",
    every: "1 second",
  });

/** Claims `hostname` on `target`'s port and proves it, so the gateway serves it. */
const served = Effect.fn("FenceLab.served")(function* (
  node: Node,
  target: Effect.Success<ReturnType<typeof httpUnit>>,
  hostname: string,
) {
  const domains = yield* Domains;
  const claimed = yield* domains.claim(node.admin, target.unit.id, {
    hostname,
    portId: target.port.id,
  });
  const { verification } = asHttp(claimed.domain);
  Lab.txtRecords.set(verification.name, [[verification.value]]);
  const acme = yield* domains.checkDns(claimed.domain.id);
  assert.strictEqual(acme, "active");
  return claimed.domain;
});

const syncUntil = (wanted: (status: Effect.Success<CaddySync["Service"]["status"]>) => boolean) =>
  Effect.flatMap(CaddySync, ({ reconcileNow }) =>
    Lab.until(reconcileNow, wanted, { within: "3 minutes", every: "1 second" }),
  );

/**
 * A unix-socket proxy in front of Caddy's admin socket. While `cut`, every connection it has and
 * every one it is offered is dropped: alloco's admin calls answer nothing, Caddy runs on.
 */
const socketCutter = (listen: string, upstream: string) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly server: NodeNet.Server; readonly cut: (on: boolean) => void }>(
      (resume) => {
        const server = NodeNet.createServer();
        const open = new Set<NodeNet.Socket>();
        let cutting = false;
        server.on("connection", (client) => {
          if (cutting) {
            client.destroy();
            return;
          }
          open.add(client);
          const caddy = NodeNet.connect(upstream);
          client.pipe(caddy);
          caddy.pipe(client);
          const drop = () => {
            open.delete(client);
            client.destroy();
            caddy.destroy();
          };
          client.on("close", drop);
          client.on("error", drop);
          caddy.on("close", drop);
          caddy.on("error", drop);
        });
        const cut = (on: boolean) => {
          cutting = on;
          if (on) for (const socket of open) socket.destroy();
        };
        server.listen(listen, () => resume(Effect.succeed({ server, cut })));
      },
    ),
    (proxy) =>
      Effect.callback<void>((resume) => {
        proxy.cut(true);
        proxy.server.close(() => resume(Effect.void));
      }),
  );

layer(Lab.platform, { excludeTestServices: true })("Lab: gateway fences", (it) => {
  it.effect("keeps a stale route's address from another organisation until Caddy drops it", () =>
    Effect.gen(function* () {
      const root = yield* Lab.scratch("node-");
      const store = yield* TestStore.dataDir;
      const proxySocket = `${yield* Lab.scratch("caddy-cut-")}/admin.sock`;
      const proxy = yield* socketCutter(proxySocket, `${Lab.stateDirOf(root)}/gateway/admin.sock`);
      yield* Lab.live(
        () =>
          Effect.gen(function* () {
            const node = yield* TestNode.signedIn("fence");
            const oldProject = yield* projectIn(node, node.org, "old");
            const old = yield* httpUnit(node, oldProject.id, "old");
            yield* served(node, old, OLD);
            yield* (yield* CaddyContainer).ensureRunning;
            yield* syncUntil((status) => stateOf(status) === "synced");
            yield* reachedAs(OLD, "/", "200 server:old");
            yield* Effect.logInfo("lab: old served");

            // Caddy's admin socket answers nothing: it runs on with the old route.
            proxy.cut(true);
            yield* deleted(node, `/api/units/${old.unit.id}`);
            yield* deleted(node, `/api/projects/${oldProject.id}`);
            const stale = yield* syncUntil(
              (status) => stateOf(status) === "unreachable" && status.fenced.addresses === 1,
            );
            assert.deepStrictEqual(stale.fenced, { addresses: 1, hostnames: 1 });
            yield* Effect.logInfo("lab: old deleted, Caddy unreachable");

            const organisations = yield* Organisations;
            const other = yield* organisations.create(node.admin, {
              name: "other",
              budget: BUDGET,
            });
            const otherProject = yield* projectIn(node, other.id, "next");
            assert.notStrictEqual(otherProject.subnet, oldProject.subnet);
            const next = yield* httpUnit(node, otherProject.id, "next");
            assert.notStrictEqual(next.unit.bridgeIp, old.unit.bridgeIp);
            const meanwhile = yield* reached(OLD);
            assert.notInclude(
              meanwhile,
              "server:next",
              "the old name never reaches the new server",
            );
            yield* Effect.logInfo(`lab: old name answers "${meanwhile}" while Caddy is stale`);

            // Caddy answers again: alloco reads it back without the route, and lets the address go.
            proxy.cut(false);
            const synced = yield* syncUntil(
              (status) => stateOf(status) === "synced" && status.fenced.addresses === 0,
            );
            assert.deepStrictEqual(synced.fenced, { addresses: 0, hostnames: 0 });
            const after = yield* reached(OLD);
            assert.notInclude(after, "server:");

            const againProject = yield* projectIn(node, other.id, "again");
            assert.strictEqual(againProject.subnet, oldProject.subnet, "the /24 is free again");
            const again = yield* httpUnit(node, againProject.id, "again");
            assert.strictEqual(again.unit.bridgeIp, old.unit.bridgeIp, "and so is the address");
            const running = yield* TestNode.unitOf(node, again.unit.id);
            assert.strictEqual(running.observedState, "running");
            yield* Effect.logInfo("lab: address reused once Caddy let go");
            yield* Lab.noLockOrderViolations;
          }),
        { root, store },
        { caddyClientSocket: proxySocket },
      );
    }).pipe(Effect.scoped),
  );
});
