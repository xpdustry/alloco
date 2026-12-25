import * as NodeProcess from "node:process";

import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Logger from "@alloco/core/observability/Logger.ts";
import * as BunCrypto from "@effect/platform-bun/BunCrypto";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Host from "#host/Host.ts";

import * as CgroupMetrics from "./CgroupMetrics.ts";
import * as DnsRegistry from "./DnsRegistry.ts";
import * as DnsServer from "./DnsServer.ts";
import * as Ipam from "./Ipam.ts";
import * as Kernel from "./Kernel.ts";
import * as Command from "./NetCommand.ts";
import * as Names from "./NetworkInterfaceNames.ts";
import * as NetworkRuntime from "./NetworkRuntime.ts";
import * as PortRelay from "./PortRelay.ts";
import * as TestProbe from "./TestProbe.ts";
import type * as Topology from "./Topology.ts";

/**
 * Two projects on the real kernel: `red` holds a1 and a2, `blue` holds b1, and `outside` is another
 * machine on a public network. Containers are processes in namespaces that `unshare` made, as
 * `runc create` leaves them.
 */
const INSTALLATION = "lab";
const TABLE = Names.tableOf(INSTALLATION);
const PORT = 8000;
const HOST = "192.0.2.1";
const OUTSIDE = "192.0.2.2";
const HOST6 = "2001:db8:a110::1";
const OUTSIDE6 = "2001:db8:a110::2";
/** Private services the host can reach through `outside`. */
const METADATA = "169.254.169.254";
const INTRANET = "10.99.0.1";
/** Services of the host itself. Containers with internet access may use only `OPEN_PORT`. */
const HOST_PORT = 7100;
const OPEN_PORT = 7200;
const RESOLVER = "127.42.9.1";
const RED = { key: "red", ipv4: "10.42.1.0/24", ipv6: "fd0a:42:0:1::/64" };
const BLUE = { key: "blue", ipv4: "10.42.2.0/24", ipv6: "fd0a:42:0:2::/64" };
const A1 = "10.42.1.2";
const A2 = "10.42.1.3";
const B1 = "10.42.2.2";
const A_TYPE = "1";

const ROOT = { tags: ["root"] };
const platform = Layer.mergeAll(BunServices.layer, BunCrypto.layerSecureRandom, Logger.silent);
const hostLayer = Host.layer().pipe(Layer.provideMerge(platform));

const networkLayer = (stateDir: string) =>
  // The firewall stays as a test leaves it until the test asks for the repair.
  NetworkRuntime.layer({ installation: INSTALLATION, repairInterval: Duration.hours(1) }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Kernel.layer({
          installation: INSTALLATION,
          stateDir,
          hostPorts: [{ protocol: "tcp", port: OPEN_PORT }],
        }),
        DnsServer.layer({ upstreams: [{ address: RESOLVER, port: 53 }] }),
        PortRelay.layer,
      ),
    ),
    Layer.provideMerge(Layer.fresh(DnsRegistry.layer)),
  );

const resolver = Effect.gen(function* () {
  const registry = yield* DnsRegistry.DnsRegistry;
  const server = yield* DnsServer.DnsServer;
  yield* registry.replace([
    {
      network: "public",
      container: "public",
      name: "public.example",
      aliases: [],
      ipv4: Ipam.Ipv4.make("203.0.113.9"),
      ipv6: null,
      egress: "none",
    },
  ]);
  yield* server.serve({ network: "public", address: RESOLVER, accepts: () => true });
});
const resolverLayer = Layer.effectDiscard(resolver).pipe(
  Layer.provide(DnsServer.layer()),
  Layer.provide(Layer.fresh(DnsRegistry.layer)),
);

const probe = [NodeProcess.execPath, TestProbe.PROGRAM] as const;
const inside = (namespace: string) => ["nsenter", `--net=${namespace}`, ...probe] as const;

interface Machine {
  readonly pid: number;
  readonly ask: (...args: ReadonlyArray<string>) => Effect.Effect<string>;
  readonly ip: (...args: ReadonlyArray<string>) => Effect.Effect<string>;
}

const makeLab = Effect.gen(function* () {
  const runner = yield* Command.make;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-net-" });

  const run = (command: ReadonlyArray<string>, stdin?: string) => {
    const [program = "", ...args] = command;
    return Effect.orDie(Effect.map(runner.run(program, args, stdin), (text) => text.trim()));
  };

  const start = Effect.fn("Lab.start")(
    function* (command: ReadonlyArray<string>) {
      const [program = "", ...args] = command;
      const child = yield* spawner.spawn(
        ChildProcess.make(program, args, { stdin: "ignore", stderr: "inherit" }),
      );
      const ready = yield* Deferred.make<void>();
      const ended = Deferred.die(ready, `${command.join(" ")} ended before it was ready`);
      yield* Loops.each(Stream.decodeText(child.stdout), () =>
        Deferred.succeed(ready, undefined),
      ).pipe(Effect.ensuring(ended), Effect.forkIn(scope));
      yield* Deferred.await(ready);
      return child;
    },
    Scope.provide(scope),
    Effect.orDie,
  );

  const machine = (pid: number, namespace: string): Machine => ({
    pid,
    ask: (...args) => run([...inside(namespace), ...args]),
    ip: (...args) => run(["nsenter", `--net=${namespace}`, "ip", ...args]),
  });

  /**
   * A process in a user namespace and a network namespace of its own, and a server on `PORT` that
   * joined it. The namespace lasts as long as either of them.
   */
  const container = Effect.fn("Lab.container")(function* (name: string) {
    const unshare = ["unshare", "--user", "--map-root-user", "--net"];
    const holder = yield* start([...unshare, "sh", "-c", "echo ready; exec sleep infinity"]);
    const namespace = `/proc/${holder.pid}/ns/net`;
    const server = yield* start([...inside(namespace), "serve", name, "::", String(PORT)]);
    const stop = Effect.andThen(server.kill(), holder.kill()).pipe(Effect.orDie);
    return { ...machine(holder.pid, namespace), serverPid: server.pid, stop };
  });

  yield* Effect.acquireRelease(
    run(
      ["ip", "-batch", "-"],
      `netns add lab-outside
link add lab-out type veth peer name eth0 netns lab-outside
addr add ${HOST}/30 dev lab-out
addr add ${HOST6}/64 dev lab-out nodad
link set lab-out up
`,
    ),
    // The kernel removes a namespace's interfaces some time after its name is gone.
    () => run(["ip", "-batch", "-"], "link del lab-out\nnetns del lab-outside\n"),
  );
  yield* run(
    ["ip", "-netns", "lab-outside", "-batch", "-"],
    `link set lo up
addr add ${OUTSIDE}/30 dev eth0
addr add ${OUTSIDE6}/64 dev eth0 nodad
addr add ${METADATA}/32 dev lo
addr add ${INTRANET}/32 dev lo
link set eth0 up
route add default via ${HOST}
route add default via ${HOST6}
`,
  );
  yield* run(
    ["ip", "-batch", "-"],
    `route add ${METADATA}/32 via ${OUTSIDE}\nroute add ${INTRANET}/32 via ${OUTSIDE}\n`,
  );
  const away = inside("/run/netns/lab-outside");
  const outsideServer = yield* start([...away, "serve", "outside", "::", String(PORT)]);
  yield* start([...probe, "serve", "host", "0.0.0.0", String(HOST_PORT)]);
  yield* start([...probe, "serve", "gateway", "0.0.0.0", String(OPEN_PORT)]);

  return {
    run,
    container,
    stateDir,
    outside: machine(outsideServer.pid, "/run/netns/lab-outside"),
    host: machine(NodeProcess.pid, "/proc/self/ns/net"),
  };
});

const spec = (
  name: string,
  network: string,
  extra: Partial<Topology.EndpointSpec> = {},
): Topology.EndpointSpec => ({ container: name, network, name, egress: "internet", ...extra });

const published = (
  protocol: Topology.Publication["protocol"],
  hostPort: number,
  hostIp = "0.0.0.0",
): Topology.Publication => ({ protocol, hostIp, hostPort, containerPort: PORT });

const answers = <K extends string>(asks: Readonly<Record<K, Effect.Effect<string>>>) =>
  Effect.all(asks, { concurrency: 4 });

const reachable = (asked: Readonly<Record<string, string>>) =>
  Arr.flatMap(Object.entries(asked), ([name, answer]) =>
    answer === "unreachable" ? [] : [`${name}: ${answer}`],
  );

const openNetwork = Effect.fn("Lab.openNetwork")(function* (stateDir: string) {
  const services = yield* Layer.build(networkLayer(stateDir));
  return Context.get(services, NetworkRuntime.NetworkRuntime);
}, Effect.orDie);

const scene = Effect.gen(function* () {
  const lab = yield* makeLab;
  yield* Layer.build(resolverLayer);
  const network = yield* openNetwork(lab.stateDir);
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* network.prune(new Set());
      yield* network.removeNetwork("red");
      yield* network.removeNetwork("blue");
    }).pipe(Effect.orDie),
  );
  const { resolvConfPath } = yield* network.ensureNetwork(RED);
  yield* network.ensureNetwork(BLUE);
  const [a1, a2, b1] = yield* Effect.all(
    [lab.container("a1"), lab.container("a2"), lab.container("b1")],
    { concurrency: "unbounded" },
  );
  return { ...lab, network, resolvConfPath, a1, a2, b1 };
});
type Scene = Effect.Success<typeof scene>;

const attachAll = ({ network, a1, a2, b1 }: Scene, extra: Partial<Topology.EndpointSpec> = {}) =>
  Effect.all(
    [
      network.attachPid(a1.pid, spec("a1", "red", extra)),
      network.attachPid(a2.pid, spec("a2", "red", { aliases: ["db"], egress: "none" })),
      network.attachPid(b1.pid, spec("b1", "blue")),
    ],
    { concurrency: 1 },
  );

const onLinux = <A, E>(
  name: string,
  use: (scene: Scene) => Effect.Effect<A, E, Host.Host | FileSystem.FileSystem | Scope.Scope>,
) =>
  it.live(
    name,
    () => scene.pipe(Effect.flatMap(use), Effect.scoped, Effect.provide(hostLayer)),
    ROOT,
  );

const PING = ["-c", "1", "-W", "1", "-q"];
const port = String(PORT);

onLinux("lets a project's containers meet, and keeps them off everything private", (lab) =>
  Effect.gen(function* () {
    const { a1, a2, b1, host, outside } = lab;
    yield* attachAll(lab);
    const pinged = yield* lab.run(["nsenter", `--net=/proc/${a1.pid}/ns/net`, "ping", ...PING, A2]);
    assert.include(pinged, "1 received");
    const reached = yield* answers({
      "a1 to a2": a1.ask("tcp", A2, port),
      "a1 to a2 over UDP": a1.ask("udp", A2, port),
      "a1 to a2 over IPv6": a1.ask("tcp", "fd0a:42:0:1::3", port),
      "a2 to a1": a2.ask("tcp", A1, port),
      "a1 to the internet": a1.ask("tcp", OUTSIDE, port),
      "a1 to the internet over UDP": a1.ask("udp", OUTSIDE, port),
      "a1 to the internet over IPv6": a1.ask("tcp", OUTSIDE6, port),
      "a1 to the open host port": a1.ask("tcp", HOST, String(OPEN_PORT)),
      "host to metadata": host.ask("tcp", METADATA, port),
      "host to intranet": host.ask("tcp", INTRANET, port),
      "host to its own service": host.ask("tcp", "127.0.0.1", String(HOST_PORT)),
    });
    assert.deepStrictEqual(reached, {
      "a1 to a2": `a2 saw ${A1}`,
      "a1 to a2 over UDP": `a2 saw ${A1}`,
      "a1 to a2 over IPv6": "a2 saw fd0a:42:0:1::2",
      "a2 to a1": `a1 saw ${A2}`,
      "a1 to the internet": `outside saw ${HOST}`,
      "a1 to the internet over UDP": `outside saw ${HOST}`,
      "a1 to the internet over IPv6": `outside saw ${HOST6}`,
      "a1 to the open host port": `gateway saw ${A1}`,
      "host to metadata": `outside saw ${HOST}`,
      "host to intranet": `outside saw ${HOST}`,
      "host to its own service": "host saw 127.0.0.1",
    });
    const dropped = yield* answers({
      "a1 to b1": a1.ask("tcp", B1, port),
      "a1 to b1 over UDP": a1.ask("udp", B1, port),
      "a1 to b1 over IPv6": a1.ask("tcp", "fd0a:42:0:2::2", port),
      "b1 to a1": b1.ask("tcp", A1, port),
      "a1 to metadata": a1.ask("tcp", METADATA, port),
      "a1 to intranet": a1.ask("tcp", INTRANET, port),
      "a1 to a host service": a1.ask("tcp", HOST, String(HOST_PORT)),
      "a1 to a host service by its gateway": a1.ask("tcp", "10.42.1.1", String(HOST_PORT)),
      "a1 to a host service by another gateway": a1.ask("tcp", "10.42.2.1", String(HOST_PORT)),
      "a1 to loopback": a1.ask("tcp", "127.0.0.1", String(HOST_PORT)),
      "a2 to the internet": a2.ask("tcp", OUTSIDE, port),
      "a2 to the internet over UDP": a2.ask("udp", OUTSIDE, port),
      "a2 to the internet over IPv6": a2.ask("tcp", OUTSIDE6, port),
      "a2 to the open host port": a2.ask("tcp", HOST, String(OPEN_PORT)),
      "a2 to b1": a2.ask("tcp", B1, port),
      "outside to a1": outside.ask("tcp", A1, port),
      "outside to a1 over IPv6": outside.ask("tcp", "fd0a:42:0:1::2", port),
    });
    assert.deepStrictEqual(reachable(dropped), []);
  }),
);

onLinux("drops what a container sends under another container's address", (lab) =>
  Effect.gen(function* () {
    const { a1, run } = lab;
    const [{ veth, mac }] = yield* attachAll(lab);
    const forgedMac = "02:de:ad:00:00:01";
    // The bridge hook comes right after the veth's ingress hook, so it sees what the guard lets by.
    yield* Effect.acquireRelease(
      run(
        ["sh", "-c", "cat | nft -f -"],
        `table bridge lab {
  counter honest {}
  counter forged_ip {}
  counter forged_ip6 {}
  counter forged_arp {}
  counter forged_mac {}
  chain seen {
    type filter hook prerouting priority -300; policy accept;
    iifname "${veth}" ip saddr ${A1} counter name honest
    iifname "${veth}" ip saddr ${A2} counter name forged_ip
    iifname "${veth}" ip6 saddr fd0a:42:0:1::3 counter name forged_ip6
    iifname "${veth}" arp saddr ip ${A2} counter name forged_arp
    iifname "${veth}" ether saddr ${forgedMac} counter name forged_mac
  }
}
`,
      ),
      () => run(["nft", "delete", "table", "bridge", "lab"]),
    );
    const seen = Effect.gen(function* () {
      const listed = yield* run(["nft", "list", "counters", "table", "bridge", "lab"]);
      return Arr.flatMap(
        Array.from(listed.matchAll(/counter (?<name>\w+) \{\s+packets (?<packets>\d+)/gu)),
        ({ groups }) => (groups?.["packets"] === "0" ? [] : [groups?.["name"]]),
      );
    });
    const gateway = Ipam.macOf(Ipam.Ipv4.make("10.42.1.1"));
    /** A known gateway lets a packet leave without the answer to a neighbour request. */
    const knowGateway = Effect.forEach(
      ["10.42.1.1", "fd0a:42:0:1::1"],
      (address) => a1.ip("neigh", "replace", address, "lladdr", gateway, "dev", "eth0"),
      { concurrency: 1, discard: true },
    );
    const forge = Effect.gen(function* () {
      yield* knowGateway;
      yield* a1.ask("tcp", "10.42.1.1", port);
      yield* a1.ask("udp", "10.42.1.99", port);
      yield* a1.ask("udp", "fd0a:42:0:1::1", port);
      yield* a1.ip("link", "set", "eth0", "address", forgedMac);
      yield* knowGateway;
      yield* a1.ask("udp", "10.42.1.1", port);
      yield* a1.ip("link", "set", "eth0", "address", mac);
    });

    const honest = yield* a1.ask("tcp", A2, port);
    assert.strictEqual(honest, `a2 saw ${A1}`);
    yield* a1.ip("addr", "add", `${A2}/24`, "dev", "eth0");
    yield* a1.ip("addr", "add", "fd0a:42:0:1::3/64", "dev", "eth0", "nodad");
    yield* a1.ip("route", "add", "10.42.1.1", "dev", "eth0", "src", A2);
    yield* a1.ip("route", "add", "10.42.1.99", "dev", "eth0", "src", A2);
    yield* a1.ip("route", "add", "fd0a:42:0:1::1", "dev", "eth0", "src", "fd0a:42:0:1::3");
    yield* forge;
    const guarded = yield* seen;
    assert.deepStrictEqual(guarded, ["honest"]);
    yield* run(["nft", "delete", "table", "netdev", TABLE]);
    yield* forge;
    const unguarded = yield* seen;
    assert.deepStrictEqual(unguarded, [
      "honest",
      "forged_ip",
      "forged_ip6",
      "forged_arp",
      "forged_mac",
    ]);
  }),
);

onLinux("publishes a port", (lab) =>
  Effect.gen(function* () {
    const { a1, a2, b1, host, outside } = lab;
    const ports = [published("tcp", 9000), published("udp", 9000), published("tcp", 9000, "::")];
    yield* attachAll(lab, { ports: [...ports, published("tcp", 9001, "127.0.0.1")] });
    const reached = yield* answers({
      outside: outside.ask("tcp", HOST, "9000"),
      "outside over UDP": outside.ask("udp", HOST, "9000"),
      "outside over IPv6": outside.ask("tcp", HOST6, "9000"),
      host: host.ask("tcp", HOST, "9000"),
      "host by loopback": host.ask("tcp", "127.0.0.1", "9001"),
      "a1 itself": a1.ask("tcp", HOST, "9000"),
      "a1 itself over UDP": a1.ask("udp", HOST, "9000"),
      "a2 beside it": a2.ask("tcp", HOST, "9000"),
      "b1 of another project": b1.ask("tcp", HOST, "9000"),
      "outside to the loopback port": outside.ask("tcp", HOST, "9001"),
    });
    assert.deepStrictEqual(reached, {
      outside: `a1 saw ${OUTSIDE}`,
      "outside over UDP": `a1 saw ${OUTSIDE}`,
      "outside over IPv6": `a1 saw ${OUTSIDE6}`,
      host: `a1 saw ${HOST}`,
      "host by loopback": "a1 saw 10.42.1.1",
      "a1 itself": "a1 saw 10.42.1.1",
      "a1 itself over UDP": "a1 saw 10.42.1.1",
      "a2 beside it": "a1 saw 10.42.1.1",
      "b1 of another project": `a1 saw ${B1}`,
      "outside to the loopback port": "unreachable",
    });
  }),
);

/** The `FORWARD` chain of iptables, with the policy that Docker and ufw give it. */
const hostForwardChain = Effect.fn("Lab.hostForwardChain")(function* (run: Scene["run"]) {
  const chain = ["ip", "filter", "FORWARD"] as const;
  const list = Effect.map(run(["nft", "-a", "list", "chain", ...chain]), (text) =>
    text.split("\n"),
  );
  const tables = yield* run(["nft", "list", "tables"]);
  const existed = tables.split("\n").includes("table ip filter");
  const setPolicy = (policy: string) =>
    run([
      "nft",
      `add chain ip filter FORWARD { type filter hook forward priority filter; policy ${policy}; }`,
    ]);
  yield* run(["nft", "add", "table", "ip", "filter"]);
  yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const before = existed ? yield* run(["nft", "list", "table", "ip", "filter"]) : "";
      yield* setPolicy("drop");
      return /hook forward .*policy drop/u.test(before) ? "drop" : "accept";
    }),
    (policy) => (existed ? setPolicy(policy) : run(["nft", "delete", "table", "ip", "filter"])),
  );
  const remove = (text: string) =>
    Effect.flatMap(list, (lines) =>
      Effect.forEach(
        Arr.filter(lines, (line) => line.includes(text)),
        (line) =>
          run(["nft", "delete", "rule", ...chain, "handle", line.split("# handle ")[1] ?? ""]),
        { concurrency: 1, discard: true },
      ),
    );
  return { add: (rule: string) => run(["nft", `add rule ip filter FORWARD ${rule}`]), remove };
});

onLinux("lets the host's firewall refuse first, and passes what only its policy drops", (lab) =>
  Effect.gen(function* () {
    const { network, outside, run } = lab;
    yield* attachAll(lab, { ports: [published("tcp", 9000)] });
    const chain = yield* hostForwardChain(run);
    const ban = `ip saddr ${OUTSIDE} counter drop comment "lab ban"`;
    yield* Effect.acquireRelease(chain.add(ban), () => chain.remove("lab ban"));
    const repaired = yield* network.repair;
    assert.isTrue(repaired);
    const banned = yield* outside.ask("tcp", HOST, "9000");
    assert.strictEqual(banned, "unreachable");
    yield* chain.remove("lab ban");
    const allowed = yield* outside.ask("tcp", HOST, "9000");
    assert.strictEqual(allowed, `a1 saw ${OUTSIDE}`);
    yield* Effect.map(network.forwardingRefused, (none) => assert.deepStrictEqual(none, []));

    yield* chain.add('counter reject with icmp host-prohibited comment "lab ban"');
    yield* network.repair;
    const refused = yield* network.forwardingRefused;
    assert.deepStrictEqual(refused, ["IPv4"]);
  }),
);

onLinux("cuts containers off while the firewall is gone, until it is repaired", (lab) =>
  Effect.gen(function* () {
    const { a1, b1, host, outside, network, run } = lab;
    yield* attachAll(lab, { ports: [published("tcp", 9000)] });
    const asks = {
      internet: a1.ask("tcp", OUTSIDE, port),
      "internet over IPv6": a1.ask("tcp", OUTSIDE6, port),
      "another project": a1.ask("tcp", B1, port),
      "from another project": b1.ask("tcp", A1, port),
      "the open host port": a1.ask("tcp", HOST, String(OPEN_PORT)),
      "a host service by the gateway": a1.ask("tcp", "10.42.1.1", String(HOST_PORT)),
      "a host service over IPv6": a1.ask("tcp", "fd0a:42:0:1::1", String(OPEN_PORT)),
      intranet: a1.ask("tcp", INTRANET, port),
      "from outside": outside.ask("tcp", HOST, "9000"),
      "outside to the address": outside.ask("tcp", A1, port),
      "from the host": host.ask("tcp", A1, port),
    };
    yield* run(["nft", "delete", "table", "inet", TABLE]);
    yield* run(["nft", "delete", "table", "netdev", TABLE]);
    const open = yield* answers(asks);
    assert.deepStrictEqual(reachable(open), []);

    const restored = yield* Effect.all([network.repair, network.repair], { concurrency: 1 });
    assert.deepStrictEqual(restored, [true, false]);
    const repaired = yield* answers(asks);
    assert.include(repaired, {
      internet: `outside saw ${HOST}`,
      "another project": "unreachable",
      "the open host port": `gateway saw ${A1}`,
      "from outside": `a1 saw ${OUTSIDE}`,
      intranet: "unreachable",
    });

    yield* run(["ip", "rule", "del", "pref", "0", "iif", Names.bridgeOf(INSTALLATION, "red")]);
    const gated = yield* network.repair;
    assert.isTrue(gated);
  }),
);

onLinux("answers a project's names on its bridge, and nowhere else", (lab) =>
  Effect.gen(function* () {
    const { a1, a2, b1, outside, network, run, resolvConfPath } = lab;
    yield* attachAll(lab);
    const answered = yield* answers({
      name: a1.ask("dns", "10.42.1.1", "a2", A_TYPE, "udp"),
      "name over TCP": a1.ask("dns", "10.42.1.1", "a2", A_TYPE, "tcp"),
      alias: a1.ask("dns", "10.42.1.1", "db", A_TYPE, "udp"),
      "another project's": a1.ask("dns", "10.42.1.1", "b1", A_TYPE, "udp"),
      "its own project's": b1.ask("dns", "10.42.2.1", "b1", A_TYPE, "udp"),
      public: a1.ask("dns", "10.42.1.1", "public.example", A_TYPE, "udp"),
      "public over TCP": a1.ask("dns", "10.42.1.1", "public.example", A_TYPE, "tcp"),
      "public without internet access": a2.ask("dns", "10.42.1.1", "public.example", A_TYPE, "udp"),
    });
    assert.deepStrictEqual(answered, {
      name: `success; a2 A ${A2}`,
      "name over TCP": `success; a2 A ${A2}`,
      alias: `success; db CNAME a2.internal; a2.internal A ${A2}`,
      "another project's": "noSuchName",
      "its own project's": `success; b1 A ${B1}`,
      public: "success; public.example A 203.0.113.9",
      "public over TCP": "success; public.example A 203.0.113.9",
      "public without internet access": "refused",
    });
    const closed = yield* answers({
      "another project's bridge": b1.ask("dns", "10.42.1.1", "a2", A_TYPE, "udp"),
      outside: outside.ask("dns", "10.42.1.1", "a2", A_TYPE, "udp"),
      "outside over TCP": outside.ask("dns", "10.42.1.1", "a2", A_TYPE, "tcp"),
      "the host's address": outside.ask("dns", HOST, "a2", A_TYPE, "udp"),
    });
    assert.deepStrictEqual(reachable(closed), []);

    const own = `--net=/proc/${a1.pid}/ns/net`;
    const lookUp = `mount --bind ${resolvConfPath} /etc/resolv.conf && getent -s dns ahostsv4 db`;
    const libc = yield* run(["nsenter", own, "unshare", "--mount", "sh", "-c", lookUp]);
    assert.include(libc, A2);

    yield* network.detach("a2");
    const gone = yield* a1.ask("dns", "10.42.1.1", "a2", A_TYPE, "udp");
    assert.strictEqual(gone, "noSuchName");
  }),
);

onLinux("counts a container's traffic from its own side, and reads its cgroup", (lab) =>
  Effect.gen(function* () {
    const { a1, outside, run } = lab;
    const [{ veth }] = yield* attachAll(lab, { ports: [published("tcp", 9000)] });
    const cgroupPath = "/sys/fs/cgroup/alloco-lab";
    yield* Effect.acquireRelease(run(["mkdir", cgroupPath]), () =>
      Effect.andThen(a1.stop, run(["rmdir", cgroupPath])),
    );
    yield* run(["tee", `${cgroupPath}/cgroup.procs`], String(a1.serverPid));
    const services = yield* Layer.build(CgroupMetrics.layer);
    const metrics = Context.get(services, CgroupMetrics.CgroupMetrics);
    const target = { cgroupPath, veth };
    const sent = 32 * 1024 * 1024;
    const start = yield* metrics.read(target);
    yield* a1.ask("push", OUTSIDE, port, String(sent));
    const uploaded = yield* metrics.read(target);
    yield* outside.ask("push", HOST, "9000", String(sent));
    const downloaded = yield* metrics.read(target);

    const moved = (from: CgroupMetrics.Usage, to: CgroupMetrics.Usage) => ({
      rx: (to.traffic?.rxBytes ?? Number.NaN) - (from.traffic?.rxBytes ?? Number.NaN),
      tx: (to.traffic?.txBytes ?? Number.NaN) - (from.traffic?.txBytes ?? Number.NaN),
    });
    const upload = moved(start, uploaded);
    assert.isAbove(upload.tx, sent * 0.9);
    assert.isBelow(upload.rx, sent * 0.1);
    const download = moved(uploaded, downloaded);
    assert.isAbove(download.rx, sent * 0.9);
    assert.isBelow(download.tx, sent * 0.1);

    const { cpu, memory, pids } = downloaded;
    assert.isAbove(cpu?.usageUsec ?? 0, start.cpu?.usageUsec ?? 0);
    assert.isAbove(memory.current ?? 0, 0);
    assert.isAtMost(memory.workingSet ?? Number.NaN, memory.current ?? 0);
    assert.isAbove(pids.current ?? 0, 0);
  }),
);

it.live(
  "keeps containers connected across a restart, and leaves the host as it was",
  () =>
    Effect.gen(function* () {
      const lab = yield* makeLab;
      const { run, outside } = lab;
      const hostState = Effect.all(
        [
          run(["ip", "-4", "rule", "show"]),
          run(["ip", "-6", "rule", "show"]),
          run(["ip", "-brief", "link", "show", "type", "bridge"]),
          run(["ip", "-brief", "link", "show", "type", "veth"]),
        ],
        { concurrency: 1 },
      );
      const before = yield* hostState;
      const [a1, a2] = yield* Effect.all([lab.container("a1"), lab.container("a2")], {
        concurrency: 2,
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const network = yield* openNetwork(lab.stateDir);
          yield* network.ensureNetwork(RED);
          yield* network.attachPid(a1.pid, spec("a1", "red", { ports: [published("tcp", 9000)] }));
          yield* network.attachPid(a2.pid, spec("a2", "red"));
          const own = yield* Effect.flip(network.attachPid(NodeProcess.pid, spec("x", "red")));
          assert.include(own, { _tag: "NamespaceRefused", reason: "host" });
          const none = yield* Effect.flip(network.attachPid(2 ** 22 + 1, spec("x", "red")));
          assert.include(none, { _tag: "NamespaceRefused", reason: "missing" });
        }),
      );
      const meanwhile = yield* outside.ask("tcp", HOST, "9000");
      assert.strictEqual(meanwhile, `a1 saw ${OUTSIDE}`);
      yield* a2.stop;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const network = yield* openNetwork(lab.stateDir);
          yield* network.prune(new Set(["a1"]));
          const { endpoints } = yield* network.topology;
          assert.deepStrictEqual(
            Arr.map(endpoints, ({ container }) => container),
            ["a1"],
          );
          const served = yield* answers({
            published: outside.ask("tcp", HOST, "9000"),
            internet: a1.ask("tcp", OUTSIDE, port),
            dns: a1.ask("dns", "10.42.1.1", "a1", A_TYPE, "udp"),
            "dns of the stopped container": a1.ask("dns", "10.42.1.1", "a2", A_TYPE, "udp"),
          });
          assert.deepStrictEqual(served, {
            published: `a1 saw ${OUTSIDE}`,
            internet: `outside saw ${HOST}`,
            dns: "success; a1 A 10.42.1.2",
            "dns of the stopped container": "noSuchName",
          });
          yield* network.prune(new Set());
          yield* network.removeNetwork("red");
        }),
      );
      const after = yield* hostState;
      assert.deepStrictEqual(after, before);
    }).pipe(Effect.scoped, Effect.provide(hostLayer)),
  ROOT,
);
