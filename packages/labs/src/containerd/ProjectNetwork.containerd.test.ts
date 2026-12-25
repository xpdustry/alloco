/**
 * Project bridges against the live engine and the host's firewall. Servers of one project reach
 * each other by unit name, container name and address; servers of another project, or of another
 * organisation, reach none of them by any of the three. From the host's public side (a network
 * namespace routed through the host, standing in for a machine on the internet) a published port
 * answers and a server's unpublished port does not, even addressed directly. A share lets the
 * receiving organisation start a server after the shared one, and opens nothing on the network.
 * On a node with public IPv6, a server that listens on IPv4 only is reached over IPv6, from the
 * node and from outside, once it runs with `ipv4Only`, by name as before.
 */
import { Access, Catalog } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { BUDGET } from "@alloco/server/access/TestAccess.ts";
import { as, jsonText } from "@alloco/server/api/TestHttp.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";

import type * as TestNode from "#TestNode.ts";

import * as Lab from "./Lab.ts";

const PUBLISHED_PORT = 18_080;
/** Prints every IPv6 address the kernel holds, one per line, as 32 hex digits. */
const IPV6_INSIDE = String.raw`
import os
if os.path.exists("/proc/net/if_inet6"):
    for line in open("/proc/net/if_inet6"):
        print(line.split()[0])
`;
/**
 * The outside machine's link to the host: TEST-NET-3 and IPv6's documentation prefix, never routed
 * anywhere real.
 */
const OUTSIDE = { namespace: "alloco-lab-out", host: "alloco-lab-h", peer: "alloco-lab-o" };
const FROM_OUTSIDE = ["-i", OUTSIDE.host, "-j", "ACCEPT"];
const HOST_ADDRESS = "203.0.113.1";
const OUTSIDE_ADDRESS = "203.0.113.2";
const HOST_ADDRESS6 = "2001:db8:4c::1";
const OUTSIDE_ADDRESS6 = "2001:db8:4c::2";

/** `connect <host> 8080` from inside `from`: the greeting, or how it failed. */
const connect = Effect.fn("connect")(function* (from: Lab.ProbeServer, host: string) {
  const said = yield* Lab.ask(from.unitId, `connect ${host} 8080`, `connect ${host} 8080 `);
  return Str.trim(said).slice(`connect ${host} 8080 `.length);
});

const reaches = Effect.fn("reaches")(function* (
  from: Lab.ProbeServer,
  host: string,
  to: Lab.ProbeServer,
) {
  const outcome = yield* connect(from, host);
  assert.strictEqual(outcome, `ok hello_from_${to.name}`, `${from.name} reaches ${host}`);
});

const isolated = Effect.fn("isolated")(function* (from: Lab.ProbeServer, host: string) {
  const outcome = yield* connect(from, host);
  assert.isTrue(
    Str.startsWith("fail ")(outcome),
    `${from.name} must not reach ${host}: ${outcome}`,
  );
});

const inspected = Effect.fnUntraced(function* (container: string) {
  const engine = yield* Engine;
  return yield* engine.inspectContainer(ContainerId.make(container));
});

const containerName = (container: string) => Effect.map(inspected(container), ({ name }) => name);

/** The networks the container is attached to, by name. */
const networksOf = (container: string) =>
  Effect.map(inspected(container), ({ networks }) => Object.keys(networks));

/**
 * A network namespace linked to the host by a veth pair, its default route through the host: a
 * client arriving on an interface that is neither loopback nor one of alloco's bridges.
 */
const outsideMachine = Effect.acquireRelease(
  Effect.gen(function* () {
    yield* Effect.ignore(Lab.hostRun("ip", ["netns", "del", OUTSIDE.namespace]));
    yield* Lab.host("ip", ["netns", "add", OUTSIDE.namespace]);
    yield* Lab.host("ip", [
      "link",
      "add",
      OUTSIDE.host,
      "type",
      "veth",
      "peer",
      "name",
      OUTSIDE.peer,
    ]);
    yield* Lab.host("ip", ["link", "set", OUTSIDE.peer, "netns", OUTSIDE.namespace]);
    yield* Lab.host("ip", ["addr", "add", `${HOST_ADDRESS}/30`, "dev", OUTSIDE.host]);
    // `nodad`: usable at once, not after duplicate address detection.
    yield* Lab.host("ip", ["addr", "add", `${HOST_ADDRESS6}/64`, "dev", OUTSIDE.host, "nodad"]);
    yield* Lab.host("ip", ["link", "set", OUTSIDE.host, "up"]);
    // Relayed connections end on the host, where a firewall such as ufw must let them in.
    yield* Lab.host("ip6tables", ["-I", "INPUT", ...FROM_OUTSIDE]);
    const inside = ["netns", "exec", OUTSIDE.namespace, "ip"];
    yield* Lab.host("ip", [...inside, "addr", "add", `${OUTSIDE_ADDRESS}/30`, "dev", OUTSIDE.peer]);
    yield* Lab.host("ip", [
      ...inside,
      "addr",
      "add",
      `${OUTSIDE_ADDRESS6}/64`,
      "dev",
      OUTSIDE.peer,
      "nodad",
    ]);
    yield* Lab.host("ip", [...inside, "link", "set", OUTSIDE.peer, "up"]);
    yield* Lab.host("ip", [...inside, "link", "set", "lo", "up"]);
    yield* Lab.host("ip", [...inside, "route", "add", "default", "via", HOST_ADDRESS]);
    yield* Lab.host("ip", [...inside, "-6", "route", "add", "default", "via", HOST_ADDRESS6]);
  }),
  () =>
    Effect.ignore(
      Effect.andThen(
        Lab.hostRun("ip6tables", ["-D", "INPUT", ...FROM_OUTSIDE]),
        Lab.hostRun("ip", ["netns", "del", OUTSIDE.namespace]),
      ),
    ),
);

/** A TCP connection from the outside machine: the first line it was sent, or how it failed. */
const fromOutside = Effect.fn("fromOutside")(function* (address: string, port: number) {
  const ran = yield* Lab.hostRun("ip", [
    "netns",
    "exec",
    OUTSIDE.namespace,
    "timeout",
    "2",
    "bash",
    "-c",
    `exec 3<>/dev/tcp/${address}/${port} && head -n 1 <&3`,
  ]);
  return ran.code === 0 ? Str.trim(ran.output) : `fail ${ran.code}: ${Str.trim(ran.output)}`;
});

const post = Effect.fn("post")(function* (scene: TestNode.Node, path: string, json: unknown) {
  const sent = yield* scene.send(path, { method: "POST", cookie: scene.cookie, json });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 201, body);
  return sent.json;
});

layer(Lab.platform, { excludeTestServices: true })("Lab: network isolation", (it) => {
  it.effect("isolates projects, organisations, unpublished ports, and cross-org shares", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const scene = yield* Lab.setUp("/etc/eula.txt");
        yield* post(scene, `/v1/orgs/${scene.org}/port-ranges`, {
          fromPort: PUBLISHED_PORT,
          toPort: PUBLISHED_PORT,
        });
        const other = yield* Effect.flatMap(
          post(scene, `/v1/orgs/${scene.org}/projects`, { name: "elsewhere" }),
          as(Catalog.Project),
        );
        const a1 = yield* Lab.probeServer(scene, { name: "a1" });
        const a2 = yield* Lab.probeServer(scene, {
          name: "a2",
          ports: [{ containerPort: 8080, protocol: "tcp", hostPort: PUBLISHED_PORT }],
        });
        const b1 = yield* Lab.probeServer(scene, { name: "b1", projectId: other.id });

        // One project: by unit name, by its container's name, by address.
        yield* reaches(a1, "a2", a2);
        const a2Name = yield* containerName(a2.container);
        yield* reaches(a1, a2Name, a2);
        yield* reaches(a1, a2.bridgeIp, a2);
        yield* reaches(a2, "a1", a1);
        // Another project of the same organisation: by none of them, either way.
        yield* isolated(a1, "b1");
        const b1Name = yield* containerName(b1.container);
        yield* isolated(a1, b1Name);
        yield* isolated(a1, b1.bridgeIp);
        yield* isolated(b1, "a1");
        yield* isolated(b1, a1.bridgeIp);
        yield* isolated(b1, a2.bridgeIp);

        yield* outsideMachine;
        const published = yield* fromOutside(HOST_ADDRESS, PUBLISHED_PORT);
        assert.strictEqual(published, "hello from a2", "a published port answers the internet");
        const direct = yield* fromOutside(a1.bridgeIp, 8080);
        assert.isTrue(Str.startsWith("fail ")(direct), `a1's unpublished port answered: ${direct}`);
        const notHere = yield* fromOutside(HOST_ADDRESS, 8080);
        assert.isTrue(Str.startsWith("fail ")(notHere), `the host answered on 8080: ${notHere}`);

        // A share orders starts across organisations and opens no network.
        const theirs = yield* Effect.flatMap(
          post(scene, "/v1/orgs", { name: "neighbours", budget: BUDGET }),
          as(Access.Organisation),
        );
        const project = yield* Effect.flatMap(
          post(scene, `/v1/orgs/${theirs.id}/projects`, { name: "theirs" }),
          as(Catalog.Project),
        );

        const unshared = yield* Effect.exit(
          Lab.probeServer(scene, {
            name: "c0",
            projectId: project.id,
            startsAfter: [a1.unitId],
          }),
        );
        assert.isTrue(unshared._tag === "Failure", "no share, no start-after across organisations");

        yield* post(scene, "/v1/shares", {
          scope: Access.unitScope(a1.unitId),
          receivingOrgId: theirs.id,
        });
        const c1 = yield* Lab.probeServer(scene, {
          name: "c1",
          projectId: project.id,
          startsAfter: [a1.unitId],
        });
        const [mine] = yield* networksOf(a1.container);
        const joined = yield* networksOf(c1.container);
        assert.lengthOf(joined, 1, "its own project's bridge only");
        assert.notInclude(joined, mine, "not on the sharer's bridge");
        yield* isolated(c1, "a1");
        const a1Name = yield* containerName(a1.container);
        yield* isolated(c1, a1Name);
        yield* isolated(c1, a1.bridgeIp);
        yield* isolated(a1, "c1");
        yield* isolated(a1, c1.bridgeIp);

        yield* Lab.noLockOrderViolations;
      }),
    ),
  );

  it.effect("reaches a server that listens on IPv4 only over IPv6 once it runs IPv4 only", () =>
    Lab.live(
      () =>
        Effect.gen(function* () {
          const scene = yield* Lab.setUp("/etc/eula.txt");
          yield* post(scene, `/v1/orgs/${scene.org}/port-ranges`, {
            fromPort: PUBLISHED_PORT,
            toPort: PUBLISHED_PORT + 1,
          });
          const dual = yield* Lab.probeServer(scene, {
            name: "dual",
            ports: [{ containerPort: 8080, protocol: "tcp", hostPort: PUBLISHED_PORT }],
          });
          const only = yield* Lab.probeServer(scene, {
            name: "only",
            ipv4Only: true,
            ports: [{ containerPort: 8080, protocol: "tcp", hostPort: PUBLISHED_PORT + 1 }],
          });
          // The IPv6 addresses the kernel inside holds, as 32 hex digits each.
          const ipv6Inside = (container: string) =>
            Lab.besideServer(container, IPV6_INSIDE).pipe(Effect.map(Str.trim));
          const dualAt = yield* ipv6Inside(dual.container);
          assert.match(dualAt, /^fd0a/mu, "the project network has IPv6");
          const onlyAt = yield* ipv6Inside(only.container);
          assert.strictEqual(onlyAt, "", "no IPv6 address inside, not even ::1");

          const at = (host: string, port: number) => Lab.reach(host, port, "tcp", "");
          const dualOver4 = yield* at("127.0.0.1", PUBLISHED_PORT);
          assert.strictEqual(dualOver4, "answered");
          const dualOver6 = yield* at("::1", PUBLISHED_PORT);
          assert.strictEqual(dualOver6, "answered", "over the host's `localhost`");
          const onlyOver4 = yield* at("127.0.0.1", PUBLISHED_PORT + 1);
          assert.strictEqual(onlyOver4, "answered");
          const onlyOver6 = yield* at("::1", PUBLISHED_PORT + 1);
          assert.strictEqual(onlyOver6, "answered", "over IPv6");

          // From another machine over IPv6, not the node's own loopback: the IPv4-only server's
          // connections end on the host, through its INPUT rules, where the other's are forwarded.
          yield* outsideMachine;
          const dualFar = yield* fromOutside(HOST_ADDRESS6, PUBLISHED_PORT);
          assert.isTrue(
            Str.startsWith("fail ")(dualFar),
            `IPv6 reached its IPv4 listener: ${dualFar}`,
          );
          const onlyFar = yield* fromOutside(HOST_ADDRESS6, PUBLISHED_PORT + 1);
          assert.strictEqual(onlyFar, "hello from only", "over IPv6 from outside");
          const onlyFar4 = yield* fromOutside(HOST_ADDRESS, PUBLISHED_PORT + 1);
          assert.strictEqual(onlyFar4, "hello from only", "and over IPv4");

          // Names between them, both ways, as before.
          yield* reaches(dual, "only", only);
          yield* reaches(only, "dual", dual);
          yield* reaches(dual, only.bridgeIp, only);
          yield* Lab.noLockOrderViolations;
        }),
      undefined,
      { publicIpv6: true },
    ),
  );
});
