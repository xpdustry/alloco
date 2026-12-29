import { FileMode } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { canonicalJson } from "../engine/CanonicalJson.ts";
import * as Firewall from "./Firewall.ts";
import * as Command from "./NetCommand.ts";
import { NetworkFailed } from "./NetworkErrors.ts";
import * as Names from "./NetworkInterfaceNames.ts";
import * as PolicyRouting from "./PolicyRouting.ts";
import * as Topology from "./Topology.ts";

export interface Options {
  readonly installation: string;
  /** A directory on tmpfs: the state it holds describes interfaces that end with the boot. */
  readonly stateDir: string;
  readonly hostPorts: ReadonlyArray<Firewall.HostPort>;
}

const PUBLIC_FILE = FileMode.of({
  owner: { r: true, w: true },
  group: { r: true },
  other: { r: true },
});
/** Lets the reverse path check see a packet's mark. Without it, `rp_filter` drops every reply. */
const REVERSE_PATH_MARK = "ipv4/conf/all/src_valid_mark";
const MTU = 1500;

const TopologyJson = Schema.fromJsonString(Topology.Topology);
const decodeTopology = Schema.decodeUnknownEffect(TopologyJson);
const Link = Schema.Struct({
  ifname: Schema.String,
  ifalias: Schema.optionalKey(Schema.String),
});
const decodeLinks = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Link)));
const decodeRules = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(PolicyRouting.Rule)),
);

const as =
  (step: string) =>
  <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, ({ message }) => NetworkFailed.make({ step, detail: message }));

const make = Effect.fn("Kernel.make")(function* ({ installation, stateDir, hostPorts }: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* Command.make;
  const stateFile = path.join(stateDir, "topology.json");
  const owner = Names.ownerAlias(installation);
  // The kernel refuses IPv6 settings on a host booted with IPv6 off.
  const hostIpv6 = yield* Effect.orElseSucceed(
    fs.exists("/proc/sys/net/ipv6/conf/all"),
    () => false,
  );
  const families = hostIpv6 ? (["ip", "ip6"] as const) : (["ip"] as const);

  const batch = (
    lines: ReadonlyArray<string>,
    args: ReadonlyArray<string> = [],
  ): Effect.Effect<void, NetworkFailed> =>
    lines.length === 0
      ? Effect.void
      : Effect.asVoid(runner.run("ip", [...args, "-batch", "-"], `${lines.join("\n")}\n`));

  const sysctl = (name: string) => `/proc/sys/net/${name}`;
  const readSysctl = (name: string) =>
    fs.readFileString(sysctl(name)).pipe(
      Effect.map((text) => text.trim()),
      as(`Reading ${sysctl(name)}`),
    );
  const writeSysctl = (name: string, value: string) =>
    fs.writeFileString(sysctl(name), value).pipe(as(`Writing ${sysctl(name)}`));

  const replaceFile = Effect.fn("Kernel.replaceFile")(
    function* (file: string, content: string) {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(`${file}.next`, content, { mode: PUBLIC_FILE });
      yield* fs.rename(`${file}.next`, file);
    },
    (replaced, file) => as(`Writing ${file}`)(replaced),
  );

  const allLinks = runner
    .run("ip", ["-json", "link", "show"])
    .pipe(Effect.flatMap((text) => as("Reading the interfaces")(decodeLinks(text))));

  /** The interfaces of this installation. */
  const links = Effect.map(
    allLinks,
    (found) =>
      new Set(Arr.flatMap(found, ({ ifname, ifalias }) => (ifalias === owner ? [ifname] : []))),
  );

  const isPresent = (name: string) =>
    Effect.map(allLinks, (found) => found.some(({ ifname }) => ifname === name));

  const removeLink = Effect.fnUntraced(function* (name: string) {
    if (!(yield* isPresent(name))) return;
    const { stderr } = yield* runner.finish("ip", ["link", "del", "dev", name]);
    // The kernel removes a veth itself once its container's namespace ends.
    if (yield* isPresent(name)) {
      return yield* NetworkFailed.make({ step: `Removing ${name}`, detail: stderr.trim() });
    }
  });

  /** With forwarding on, the kernel ignores router advertisements unless `accept_ra` is 2. */
  const keepRouterAdvertisements = Effect.gen(function* () {
    const interfaces = yield* as("Reading the interfaces")(fs.readDirectory(sysctl("ipv6/conf")));
    yield* Effect.forEach(
      interfaces,
      Effect.fnUntraced(function* (name) {
        const setting = `ipv6/conf/${name}/accept_ra`;
        // An interface may go after the listing.
        const value = yield* Effect.option(readSysctl(setting));
        if (Option.contains(value, "1")) yield* writeSysctl(setting, "2");
      }),
      { concurrency: 1, discard: true },
    );
  });

  /** Turns IP forwarding on. Returns whether the host already had it. */
  const startForwarding = Effect.gen(function* () {
    const ipv4 = (yield* readSysctl("ipv4/ip_forward")) === "1";
    if (!ipv4) yield* writeSysctl("ipv4/ip_forward", "1");
    const ipv6 = !hostIpv6 || (yield* readSysctl("ipv6/conf/all/forwarding")) === "1";
    if (!ipv6) {
      yield* keepRouterAdvertisements;
      yield* writeSysctl("ipv6/conf/all/forwarding", "1");
    }
    return ipv4 && ipv6;
  });

  const routingPlans = (topology: Topology.Topology) =>
    Effect.forEach(
      families,
      Effect.fnUntraced(function* (family) {
        const flag = family === "ip" ? "-4" : "-6";
        const text = yield* runner.run("ip", [flag, "-json", "rule", "show"]);
        const rules = yield* as("Reading the routing rules")(decodeRules(text));
        const bridges = Arr.map(topology.networks, ({ bridge }) => bridge);
        const lines = PolicyRouting.plan(rules, bridges, Names.bridgePrefixOf(installation));
        return { flag, lines };
      }),
      { concurrency: 1 },
    );

  const routeThroughGates = Effect.fnUntraced(function* (topology: Topology.Topology) {
    const plans = yield* routingPlans(topology);
    yield* Effect.forEach(plans, ({ flag, lines }) => batch(lines, [flag]), {
      concurrency: 1,
      discard: true,
    });
  });

  const refusing = new Set<"IPv4" | "IPv6">();

  /** Changes to the iptables tables that exist: `nft` does not create them. */
  const hostRuleChanges = Effect.map(
    Effect.forEach(
      families,
      (family) =>
        Effect.map(
          runner.finish("nft", ["-a", "-t", "list", "table", family, "filter"]),
          ({ exitCode, stdout }) => {
            const listed = exitCode === 0 ? stdout : "";
            const label = family === "ip" ? "IPv4" : "IPv6";
            if (Firewall.refusesForwarding(listed)) refusing.add(label);
            else refusing.delete(label);
            return Firewall.hostFilterPlan(family, listed);
          },
        ),
      { concurrency: 1 },
    ),
    Arr.flatten,
  );

  /** From a file: `nft -f -` refuses a standard input that is a socket, as Bun's is. */
  const applyScript = Effect.fn("Kernel.applyScript")(function* (script: string) {
    const file = path.join(stateDir, "firewall.nft");
    yield* replaceFile(file, script);
    yield* runner.run("nft", ["-f", file]);
  });

  const listing = Effect.map(
    Effect.forEach(
      Firewall.tablesOf(installation),
      (table) => runner.run("nft", ["--stateless", "list", "table", ...table.split(" ")]),
      { concurrency: 1 },
    ),
    Arr.join("\n"),
  );

  /** The source guards of the last script, and what `nft` listed after it. */
  let applied: { readonly guards: string; readonly listing: string } | undefined;

  const applyFirewall = Effect.fnUntraced(function* ({ networks, endpoints }: Topology.Topology) {
    const previous = applied;
    applied = undefined;
    const live = yield* links;
    const topology = { networks, endpoints: Arr.filter(endpoints, ({ veth }) => live.has(veth)) };
    const { script, guards } = Firewall.render(
      { installation, hostPorts, topology },
      previous?.guards,
    );
    yield* applyScript(script);
    const changes = yield* hostRuleChanges;
    if (changes.length > 0) yield* applyScript(`${changes.join("\n")}\n`);
    applied = { guards, listing: yield* listing };
  });

  const enforce = Effect.fn("Kernel.enforce")(function* (topology: Topology.Topology) {
    yield* writeSysctl(REVERSE_PATH_MARK, "1");
    // Another program may change the shared rules between the reading and the change.
    yield* Bounded.retry(routeThroughGates(topology), { times: 2 });
    yield* Bounded.retry(applyFirewall(topology), { times: 2 });
  });

  const intact = Effect.fn("Kernel.intact")(function* (topology: Topology.Topology) {
    const listed = yield* Effect.option(listing);
    if (applied === undefined || !Option.contains(listed, applied.listing)) {
      applied = undefined;
      return false;
    }
    const plans = yield* routingPlans(topology);
    const hostRules = yield* hostRuleChanges;
    const reversePathMark = yield* readSysctl(REVERSE_PATH_MARK);
    return (
      reversePathMark === "1" &&
      hostRules.length === 0 &&
      plans.every(({ lines }) => lines.length === 0)
    );
  });

  /** Creates the bridge or repairs it. Returns the path of the network's `resolv.conf`. */
  const openBridge = Effect.fn("Kernel.openBridge")(function* (network: Topology.Network) {
    const { bridge } = network;
    const gateway = Topology.gatewayOf(network);
    const exists = yield* isPresent(bridge);
    // A bridge without a fixed address takes the lowest of its ports', which changes as they come.
    const mac = Topology.macOf(gateway.ipv4);
    yield* batch([
      ...(exists ? [] : [`link add name ${bridge} address ${mac} mtu ${MTU} type bridge`]),
      `link set dev ${bridge} alias ${owner}`,
      ...(hostIpv6
        ? [`link set dev ${bridge} addrgenmode ${gateway.ipv6 === null ? "none" : "eui64"}`]
        : []),
      `addr replace ${gateway.ipv4}/24 dev ${bridge}`,
      ...(gateway.ipv6 === null ? [] : [`addr replace ${gateway.ipv6}/64 dev ${bridge} nodad`]),
    ]);
    // Lets the host reach a port published on 127.0.0.1. The firewall refuses the way back in.
    yield* writeSysctl(`ipv4/conf/${bridge}/route_localnet`, "1");
    if (hostIpv6) {
      yield* writeSysctl(`ipv6/conf/${bridge}/accept_ra`, "0");
      // The kernel cannot look for a container while it still checks the bridge's own address for
      // duplicates, which takes a second after the first container comes.
      yield* writeSysctl(`ipv6/conf/${bridge}/accept_dad`, "0");
    }
    yield* batch([`link set dev ${bridge} up`]);
    const file = path.join(stateDir, bridge, "resolv.conf");
    yield* replaceFile(file, `nameserver ${gateway.ipv4}\noptions ndots:0\n`);
    return file;
  });

  /** The path of a process's network namespace, unless it is the host's own. */
  const namespaceOf = Effect.fnUntraced(function* (pid: number) {
    const refused = (detail: string) =>
      NetworkFailed.make({ step: `Connecting process ${pid}`, detail });
    const namespace = `/proc/${pid}/ns/net`;
    const theirs = yield* Effect.mapError(fs.readLink(namespace), () =>
      refused("It does not exist. It may have exited."),
    );
    // Moving an interface here and routing through it would cut the host off.
    const ours = yield* Effect.option(fs.readLink("/proc/self/ns/net"));
    if (Option.isNone(ours) || ours.value === theirs) {
      return yield* refused("It is in the host's network namespace. A container needs its own.");
    }
    return namespace;
  });

  /** Creates the veth pair and configures the container's end. The host's end stays down. */
  const connect = Effect.fn("Kernel.connect")(function* (
    { veth, mac, ipv4, ipv6 }: Topology.Endpoint,
    network: Topology.Network,
    pid: number,
  ) {
    const namespace = yield* namespaceOf(pid);
    const gateway = Topology.gatewayOf(network);
    const dev = `dev ${Names.CONTAINER_INTERFACE}`;
    yield* removeLink(veth);
    yield* batch([
      `link add name ${veth} mtu ${MTU} master ${network.bridge} type veth peer name ${Names.CONTAINER_INTERFACE} netns ${namespace} address ${mac} mtu ${MTU}`,
      `link set dev ${veth} alias ${owner}`,
      ...(hostIpv6 ? [`link set dev ${veth} addrgenmode none`] : []),
    ]);
    const inside = [
      "link set dev lo up",
      `addr add ${ipv4}/24 ${dev}`,
      ...(ipv6 === null
        ? []
        : [`link set ${dev} addrgenmode eui64`, `addr add ${ipv6}/64 ${dev} nodad`]),
      `link set ${dev} up`,
      `route add default via ${gateway.ipv4} ${dev}`,
      ...(ipv6 === null ? [] : [`route add default via ${gateway.ipv6} ${dev}`]),
    ];
    const enter = [`--net=${namespace}`, "ip", "-batch", "-"];
    yield* runner.run("nsenter", enter, `${inside.join("\n")}\n`);
  });

  /** Ends the connections of `address`: a tracked one outlives the rules that allowed it. */
  const forgetAddress = Effect.fn("Kernel.forgetAddress")(function* (address: string) {
    const family = address.includes(":") ? "ipv6" : "ipv4";
    for (const side of ["--orig-src", "--reply-src"]) {
      const args = ["-D", "-f", family, side, address];
      const { exitCode, stderr } = yield* runner.finish("conntrack", args);
      // `conntrack` exits 1 when nothing matched.
      if (exitCode === 0 || stderr.includes(" 0 flow entries have been deleted")) continue;
      const step = `Ending the connections of ${address}`;
      return yield* NetworkFailed.make({ step, detail: stderr.trim() });
    }
  });

  return {
    load: Effect.gen(function* () {
      if (!(yield* fs.exists(stateFile))) return Topology.empty;
      const text = yield* fs.readFileString(stateFile);
      return yield* decodeTopology(text);
    }).pipe(as(`Reading ${stateFile}`)),
    save: Effect.fn("Kernel.save")(function* (topology: Topology.Topology) {
      // v2026.12.9 and older need `egress` and `removals`, and a failed update goes back to one of them.
      const endpoints = Arr.map(topology.endpoints, (each) => ({ ...each, egress: "internet" }));
      const kept = canonicalJson({ ...topology, endpoints, removals: [] });
      yield* replaceFile(stateFile, kept);
    }),
    startForwarding,
    links,
    removeLinks: (names: ReadonlyArray<string>) =>
      Effect.forEach(names, removeLink, { concurrency: 1, discard: true }),
    openBridge,
    connect,
    raise: (link: string) => batch([`link set dev ${link} up`]),
    enforce,
    intact,
    /** The families whose `FORWARD` chain refused everything when last read. */
    forwardingRefused: Effect.sync(() => [...refusing]),
    forgetAddress,
  };
});

export class Kernel extends Context.Service<Kernel>()("alloco/net/Kernel", { make }) {}

export const layer = (options: Options) => Layer.effect(Kernel, make(options));
