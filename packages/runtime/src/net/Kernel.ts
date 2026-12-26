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

import { Host } from "#host/Host.ts";
import * as HostLock from "#host/HostLock.ts";

import * as Bridge from "./Bridge.ts";
import * as Firewall from "./Firewall.ts";
import * as Ipam from "./Ipam.ts";
import * as Command from "./NetCommand.ts";
import {
  type LocalRuleAmbiguous,
  NamespaceRefused,
  type NetworkCommandFailed,
  NetworkStateFailed,
} from "./NetworkErrors.ts";
import * as Names from "./NetworkInterfaceNames.ts";
import * as PolicyRouting from "./PolicyRouting.ts";
import * as Topology from "./Topology.ts";

export type IpFamily = "IPv4" | "IPv6";

type Change<A = void> = Effect.Effect<A, NetworkCommandFailed | NetworkStateFailed>;
type Enforcement<A = void> = Effect.Effect<
  A,
  NetworkCommandFailed | NetworkStateFailed | LocalRuleAmbiguous
>;

interface Shape {
  readonly load: Change<Topology.Topology>;
  readonly save: (topology: Topology.Topology) => Change;
  /** Turns IP forwarding on. Returns whether the host already had it. */
  readonly startForwarding: Change<boolean>;
  readonly links: Change<ReadonlySet<string>>;
  readonly removeLinks: (names: ReadonlyArray<string>) => Change;
  /** Creates the bridge or repairs it. Returns the path of the network's `resolv.conf`. */
  readonly openBridge: (network: Topology.Network) => Change<string>;
  readonly closeBridge: (network: Topology.Network) => Change;
  /** Creates the veth pair and configures the container's end. The host's end stays down. */
  readonly connect: (
    endpoint: Topology.Endpoint,
    network: Topology.Network,
    pid: number,
  ) => Effect.Effect<void, NetworkCommandFailed | NetworkStateFailed | NamespaceRefused>;
  readonly raise: (links: ReadonlyArray<string>) => Change;
  readonly enforce: (topology: Topology.Topology) => Enforcement;
  readonly intact: (topology: Topology.Topology) => Enforcement<boolean>;
  /** The families whose `FORWARD` chain refused everything before alloco's rules, when last read. */
  readonly forwardingRefused: Effect.Effect<ReadonlyArray<IpFamily>>;
  /** Ends the connections of `address`: a tracked one outlives the rules that allowed it. */
  readonly forgetAddress: (address: string) => Change;
}

export class Kernel extends Context.Service<Kernel, Shape>()("alloco/net/Kernel") {}

export interface Options {
  readonly installation: string;
  /** A directory on tmpfs: the state it holds describes interfaces that end with the boot. */
  readonly stateDir: string;
  readonly hostPorts: ReadonlyArray<Firewall.HostPort>;
}

const SYSCTLS = "/proc/sys/net";
const PUBLIC_FILE = FileMode.of({
  owner: { r: true, w: true },
  group: { r: true },
  other: { r: true },
});
/** Lets the reverse path check see a packet's mark. Without it, `rp_filter` drops every reply. */
const REVERSE_PATH_MARK = "ipv4/conf/all/src_valid_mark";
const VIRTUAL_CONF: ReadonlySet<string> = new Set(["all", "default"]);
const FAMILIES = [
  { flag: "-4", table: "ip", family: "IPv4" },
  { flag: "-6", table: "ip6", family: "IPv6" },
] as const;

const TopologyJson = Schema.fromJsonString(Topology.Topology);
const decodeTopology = Schema.decodeUnknownEffect(TopologyJson);
const encodeTopology = Schema.encodeEffect(TopologyJson);
const decodeLinks = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Bridge.Link)));
const decodeRules = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(PolicyRouting.Rule)),
);

/** The path of a process's network namespace, unless it is the host's own. */
const namespaceOf = Effect.fn("Kernel.namespaceOf")(function* (
  fs: FileSystem.FileSystem,
  pid: number,
) {
  const path = `/proc/${pid}/ns/net`;
  const theirs = yield* Effect.option(fs.readLink(path));
  if (Option.isNone(theirs)) return yield* NamespaceRefused.make({ path, reason: "missing" });
  // Moving an interface here and routing through it would cut the host off.
  const ours = yield* Effect.option(fs.readLink("/proc/self/ns/net"));
  if (Option.isNone(ours) || ours.value === theirs.value) {
    return yield* NamespaceRefused.make({ path, reason: "host" });
  }
  return path;
});

const make = Effect.fn("Kernel.make")(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  const path = yield* Path.Path;
  const runner = yield* Command.make;
  const stateFile = path.join(options.stateDir, "topology.json");
  const hostIpv6 = yield* fs
    .exists(`${SYSCTLS}/ipv6/conf/all`)
    .pipe(Effect.orElseSucceed(() => false));
  const families = Arr.filter(FAMILIES, ({ flag }) => flag === "-4" || hostIpv6);
  const linkOptions: Bridge.LinkOptions = {
    installation: options.installation,
    hostIpv6,
  };

  const at =
    (file: string) =>
    <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
      Effect.mapError(effect, ({ message }) =>
        NetworkStateFailed.make({ path: file, detail: message }),
      );

  const batch = (lines: ReadonlyArray<string>, args: ReadonlyArray<string> = []) =>
    lines.length === 0
      ? Effect.void
      : runner.run("ip", [...args, "-batch", "-"], `${Arr.join(lines, "\n")}\n`);

  const readSysctl = (name: string) => {
    const file = `${SYSCTLS}/${name}`;
    return Effect.map(at(file)(fs.readFileString(file)), (text) => text.trim());
  };
  const writeSysctl = (name: string, value: string) => {
    const file = `${SYSCTLS}/${name}`;
    return at(file)(fs.writeFileString(file, value));
  };

  const replaceFile = Effect.fn("Kernel.replaceFile")(function* (file: string, content: string) {
    const next = `${file}.next`;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(next, content, { mode: PUBLIC_FILE });
    yield* fs.rename(next, file);
  });

  const resolvConfOf = (network: Topology.Network) =>
    path.join(options.stateDir, network.bridge, "resolv.conf");

  const linkList = runner
    .run("ip", ["-json", "link", "show"])
    .pipe(Effect.flatMap((text) => at("ip -json link show")(decodeLinks(text))));

  const links = Effect.map(linkList, (found) => {
    const owned = Names.ownerAlias(options.installation);
    return new Set(
      Arr.flatMap(found, ({ ifname, ifalias }) => (ifalias === owned ? [ifname] : [])),
    );
  });

  const allLinks = Effect.map(linkList, (found) => new Set(Arr.map(found, (link) => link.ifname)));

  const removeLinks = Effect.fn("Kernel.removeLinks")(function* (names: ReadonlyArray<string>) {
    const live = yield* allLinks;
    const present = Arr.filter(names, (name) => live.has(name));
    yield* Effect.forEach(
      present,
      (name) =>
        runner.finish("ip", ["link", "del", "dev", name]).pipe(
          // The kernel removes a veth itself once its container's namespace ends.
          Effect.andThen(allLinks),
          Effect.filterOrFail(
            (left) => !left.has(name),
            () => NetworkStateFailed.make({ path: name, detail: "the interface was not removed" }),
          ),
        ),
      { concurrency: 1, discard: true },
    );
  });

  /** With forwarding on, the kernel ignores router advertisements unless `accept_ra` is 2. */
  const keepRouterAdvertisements = Effect.gen(function* () {
    const directory = `${SYSCTLS}/ipv6/conf`;
    const interfaces = yield* at(directory)(fs.readDirectory(directory));
    yield* Effect.forEach(
      interfaces,
      (name) =>
        readSysctl(`ipv6/conf/${name}/accept_ra`).pipe(
          Effect.flatMap((value) =>
            value === "1" ? writeSysctl(`ipv6/conf/${name}/accept_ra`, "2") : Effect.void,
          ),
          // An interface of another installation may go after the listing.
          Effect.catch((failure) =>
            Effect.flatMap(allLinks, (live) =>
              live.has(name) || VIRTUAL_CONF.has(name) ? Effect.fail(failure) : Effect.void,
            ),
          ),
        ),
      { concurrency: 1, discard: true },
    );
  });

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

  const rulesOf = (flag: string) =>
    runner
      .run("ip", [flag, "-json", "rule", "show"])
      .pipe(Effect.flatMap((text) => at("ip -json rule show")(decodeRules(text))));

  const routingPlan = (topology: Topology.Topology) => {
    const bridges = Arr.map(topology.networks, ({ bridge }) => bridge);
    const prefix = Names.bridgePrefixOf(options.installation);
    return Effect.forEach(
      families,
      ({ flag }) =>
        rulesOf(flag).pipe(
          Effect.flatMap((rules) => Effect.fromResult(PolicyRouting.plan(rules, bridges, prefix))),
          Effect.map((lines) => ({ flag, lines })),
        ),
      { concurrency: 1 },
    );
  };

  const applyRoutingPlan = (topology: Topology.Topology) =>
    Effect.flatMap(routingPlan(topology), (plans) =>
      Effect.forEach(plans, ({ flag, lines }) => batch(lines, [flag]), {
        concurrency: 1,
        discard: true,
      }),
    );

  const changeSharedRules = (change: Enforcement) =>
    HostLock.exclusively(
      host,
      "routingRules",
    )(change).pipe(
      Effect.catchTags({
        LockHeld: ({ path: file, message }) =>
          NetworkStateFailed.make({ path: file, detail: message }),
        HostFsError: ({ path: file, message }) =>
          NetworkStateFailed.make({ path: file, detail: message }),
      }),
    );

  const routeThroughGates = Effect.fnUntraced(function* (topology: Topology.Topology) {
    const plans = yield* routingPlan(topology);
    if (plans.every(({ lines }) => lines.length === 0)) return;
    yield* changeSharedRules(applyRoutingPlan(topology));
  });

  let forwardingRefused: ReadonlyArray<IpFamily> = [];

  /** Changes to the iptables tables that exist: `nft` does not create them. */
  const hostRuleChanges = Effect.gen(function* () {
    const plans = yield* Effect.forEach(
      families,
      ({ table, family }) =>
        Effect.map(
          runner.finish("nft", ["-a", "-t", "list", "table", table, "filter"]),
          ({ exitCode, stdout }) => ({
            family,
            ...Firewall.hostFilterPlan(table, exitCode === 0 ? stdout : ""),
          }),
        ),
      { concurrency: 1 },
    );
    forwardingRefused = Arr.flatMap(plans, ({ family, refusesForwarding }) =>
      refusesForwarding ? [family] : [],
    );
    return Arr.flatMap(plans, ({ lines }) => lines);
  });

  /** From a file: `nft -f -` refuses a standard input that is a socket, as Bun's is. */
  const applyScript = Effect.fn("Kernel.applyScript")(function* (script: string) {
    const file = path.join(options.stateDir, "firewall.nft");
    yield* at(file)(replaceFile(file, script));
    yield* runner.run("nft", ["-f", file]);
  });

  const applyHostRules = Effect.gen(function* () {
    const changes = yield* hostRuleChanges;
    if (changes.length > 0) yield* applyScript(`${Arr.join(changes, "\n")}\n`);
  });

  const listings = Effect.forEach(
    Firewall.tablesOf(options.installation),
    (table) => runner.run("nft", ["--stateless", "list", "table", ...table.split(" ")]),
    { concurrency: 1 },
  );
  let baseline:
    | { applied: Firewall.Applied; markers: ReadonlyArray<string>; fingerprint: string }
    | undefined;

  const enforce = Effect.fn("Kernel.enforce")(function* (topology: Topology.Topology) {
    let previous = baseline?.applied;
    baseline = undefined;
    yield* writeSysctl(REVERSE_PATH_MARK, "1");
    yield* Bounded.retry(routeThroughGates(topology), { times: 2 });
    const apply = Effect.gen(function* () {
      const veths = yield* links;
      const applied = {
        topology,
        options: { installation: options.installation, hostPorts: options.hostPorts, veths },
      };
      const { text, markers } = Firewall.render(applied, previous);
      previous = undefined;
      yield* applyScript(text);
      // The host's filter rules and their handles are shared by every installation.
      if ((yield* hostRuleChanges).length > 0) yield* changeSharedRules(applyHostRules);
      const listed = yield* listings;
      const fingerprint = Firewall.verified(markers, listed);
      if (fingerprint === undefined)
        return yield* NetworkStateFailed.make({
          path: "nft",
          detail: "The firewall changed while it was being applied. Try again.",
        });
      return { applied, markers, fingerprint };
    });
    baseline = yield* Bounded.retry(apply, { times: 2 });
  });

  const intact = Effect.fn("Kernel.intact")(function* (topology: Topology.Topology) {
    if (baseline === undefined) return false;
    const listed = yield* Effect.option(listings);
    if (
      Option.isNone(listed) ||
      Firewall.verified(baseline.markers, listed.value) !== baseline.fingerprint
    ) {
      baseline = undefined;
      return false;
    }
    const plans = yield* routingPlan(topology);
    const hostRules = yield* hostRuleChanges;
    const reversePathMark = yield* readSysctl(REVERSE_PATH_MARK);
    return (
      reversePathMark === "1" &&
      hostRules.length === 0 &&
      plans.every(({ lines }) => lines.length === 0)
    );
  });

  const openBridge = Effect.fn("Kernel.openBridge")(function* (network: Topology.Network) {
    const live = yield* allLinks;
    yield* batch(Bridge.bridgeUp(network, live.has(network.bridge), linkOptions));
    // Lets the host reach a port published on 127.0.0.1. The firewall refuses the way back in.
    yield* writeSysctl(`ipv4/conf/${network.bridge}/route_localnet`, "1");
    if (hostIpv6) {
      yield* writeSysctl(`ipv6/conf/${network.bridge}/accept_ra`, "0");
      // The kernel cannot look for a container while it still checks the bridge's own address for
      // duplicates, which takes a second after the first container comes.
      yield* writeSysctl(`ipv6/conf/${network.bridge}/accept_dad`, "0");
    }
    const file = resolvConfOf(network);
    yield* at(file)(replaceFile(file, Bridge.resolvConf(network.subnet)));
    return file;
  });

  const closeBridge = Effect.fn("Kernel.closeBridge")(function* (network: Topology.Network) {
    yield* removeLinks([network.bridge]);
    const directory = path.dirname(resolvConfOf(network));
    yield* at(directory)(fs.remove(directory, { recursive: true, force: true }));
  });

  const connect = Effect.fn("Kernel.connect")(function* (
    endpoint: Topology.Endpoint,
    network: Topology.Network,
    pid: number,
  ) {
    const namespacePath = yield* namespaceOf(fs, pid);
    yield* removeLinks([endpoint.veth]);
    yield* batch(Bridge.vethAdd(endpoint, network.bridge, namespacePath, linkOptions));
    yield* runner.run(
      "nsenter",
      [`--net=${namespacePath}`, "ip", "-batch", "-"],
      `${Arr.join(Bridge.containerUp(endpoint, Ipam.gatewayOf(network.subnet)), "\n")}\n`,
    );
  });

  // `conntrack` exits 1 when nothing matched.
  const forget = Effect.fn("Kernel.forget")(function* (
    address: string,
    filter: ReadonlyArray<string>,
  ) {
    const family = address.includes(":") ? "ipv6" : "ipv4";
    const args = ["-D", "-f", family, ...filter];
    const { exitCode, stderr } = yield* runner.finish("conntrack", args);
    if (exitCode === 0 || stderr.includes(" 0 flow entries have been deleted")) return;
    return yield* NetworkStateFailed.make({
      path: `conntrack ${args.join(" ")}`,
      detail: stderr.trim(),
    });
  });

  return Kernel.of({
    load: fs.exists(stateFile).pipe(
      Effect.flatMap((exists) =>
        exists
          ? Effect.flatMap(fs.readFileString(stateFile), decodeTopology)
          : Effect.succeed(Topology.empty),
      ),
      at(stateFile),
    ),
    save: (topology) =>
      at(stateFile)(
        Effect.flatMap(encodeTopology(topology), (text) => replaceFile(stateFile, text)),
      ),
    startForwarding,
    links,
    removeLinks,
    openBridge,
    closeBridge,
    connect,
    raise: (names) => batch(Arr.map(names, (name) => `link set dev ${name} up`)),
    enforce,
    intact,
    forwardingRefused: Effect.sync(() => forwardingRefused),
    forgetAddress: (address) =>
      Effect.andThen(
        forget(address, ["--orig-src", address]),
        forget(address, ["--reply-src", address]),
      ),
  });
});

export const layer = (options: Options) => Layer.effect(Kernel, make(options));
