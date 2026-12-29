import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Host } from "#host/Host.ts";

import { DnsServer } from "./DnsServer.ts";
import { Kernel } from "./Kernel.ts";
import {
  type InvalidNetwork,
  NetworkConflict,
  type NetworkFailed,
  type NetworkNotFound,
} from "./NetworkErrors.ts";
import * as PortRelay from "./PortRelay.ts";
import * as Topology from "./Topology.ts";

export type NetFailure = InvalidNetwork | NetworkConflict | NetworkNotFound | NetworkFailed;

export interface Options {
  readonly installation: string;
  readonly repairInterval?: Duration.Input;
}

const make = Effect.fn("NetworkRuntime.make")(function* (options: Options) {
  const { installation, repairInterval = Duration.seconds(5) } = options;
  const kernel = yield* Kernel;
  const host = yield* Host;
  const dns = yield* DnsServer;
  const relay = yield* PortRelay.PortRelay;
  const logger = yield* Logger;
  const lock = yield* Lease.mutex(LockOrder.Locks.networkTopology);
  let current = yield* kernel.load;

  const exclusively = <A, E>(change: Effect.Effect<A, E>) =>
    lock.use(Effect.uninterruptible(change));

  /** Names every interface on the host: saved before one is made, and after one is gone. */
  const save = Effect.fnUntraced(function* (next: Topology.Topology) {
    yield* kernel.save(next);
    current = next;
  });

  /** One address that something else listens on must not stop the containers, so it is only logged. */
  const announce = Effect.fnUntraced(function* (topology: Topology.Topology) {
    const relays = yield* relay.settle(PortRelay.routesOf(topology));
    const servers = yield* dns.settle(topology);
    for (const { message } of [...relays.values(), ...servers.values()]) {
      yield* logger.emit("network.listener.unavailable", { reason: message }, "error");
    }
    return servers;
  });

  const forget = ({ ipv4, ipv6 }: Topology.Endpoint) =>
    Effect.forEach(ipv6 === null ? [ipv4] : [ipv4, ipv6], kernel.forgetAddress, {
      concurrency: 1,
      discard: true,
    });

  /** Containers on their way out. One that a failure left here keeps its name and ports till then. */
  const leaving = new Set<string>();

  const disconnect = Effect.fnUntraced(function* (endpoint: Topology.Endpoint) {
    leaving.add(endpoint.container);
    const next = Topology.detach(current, endpoint.container);
    yield* kernel.enforce(next);
    yield* announce(next);
    yield* kernel.removeLinks([endpoint.veth]);
    yield* forget(endpoint);
    yield* save(next);
    leaving.delete(endpoint.container);
  });

  const closeNetwork = Effect.fnUntraced(function* (
    { bridge }: Topology.Network,
    next: Topology.Topology,
  ) {
    yield* kernel.removeLinks([bridge]);
    yield* kernel.enforce(next);
    yield* announce(next);
    yield* save(next);
  });

  const ensureNetwork = Effect.fnUntraced(function* (
    spec: Topology.NetworkSpec,
    record: Effect.Effect<void, NetworkFailed>,
  ) {
    const before = current;
    const known = Topology.networkOf(before, spec.key);
    const { topology, network } = yield* Effect.fromResult(
      Topology.addNetwork(before, installation, spec),
    );
    yield* record;
    const open = Effect.gen(function* () {
      yield* kernel.enforce(topology);
      const resolvConfPath = yield* kernel.openBridge(network);
      const unserved = yield* announce(topology);
      const failure = unserved.get(Topology.gatewayOf(network).ipv4);
      return failure === undefined ? resolvConfPath : yield* failure;
    });
    if (network === known) return yield* open;
    if (known !== undefined) yield* kernel.removeLinks([known.bridge]);
    yield* save(topology);
    const others = Arr.filter(before.networks, ({ key }) => key !== spec.key);
    return yield* Effect.onError(open, () =>
      Effect.ignore(closeNetwork(network, { ...before, networks: others })),
    );
  });

  const removeNetwork = Effect.fnUntraced(function* (key: string) {
    const next = yield* Effect.fromResult(Topology.removeNetwork(current, key));
    const network = Topology.networkOf(current, key);
    if (network !== undefined) yield* closeNetwork(network, next);
  });

  const refuseHostPorts = Effect.fnUntraced(function* (ports: ReadonlyArray<Topology.Publication>) {
    if (ports.length === 0) return;
    const inUse = yield* host.portsInUse;
    const relayed = PortRelay.routesOf(current);
    const clash = ports.find(
      ({ protocol, hostPort }) =>
        inUse[protocol].has(hostPort) &&
        !relayed.some((route) => route.protocol === protocol && route.hostPort === hostPort),
    );
    if (clash === undefined) return;
    return yield* NetworkConflict.make({
      detail: `Host port ${clash.hostPort}/${clash.protocol} is used by a process on the host. Choose another port.`,
    });
  });

  const attach = Effect.fnUntraced(function* (pid: number, spec: Topology.EndpointSpec) {
    const previous = Topology.endpointOf(current, spec.container);
    if (previous !== undefined) yield* disconnect(previous);
    const { topology, endpoint, network } = yield* Effect.fromResult(
      Topology.attach(current, installation, spec),
    );
    yield* save(topology);
    yield* Effect.gen(function* () {
      yield* kernel.connect(endpoint, network, pid);
      yield* kernel.enforce(topology);
      yield* kernel.raise(endpoint.veth);
    }).pipe(Effect.onError(() => Effect.ignore(disconnect(endpoint))));
    yield* announce(topology);
    return endpoint;
  });

  const detach = Effect.fnUntraced(function* (container: string) {
    const endpoint = Topology.endpointOf(current, container);
    if (endpoint !== undefined) yield* disconnect(endpoint);
  });

  /** Takes over what an earlier alloco left on the host, without the containers that ended since. */
  const recover = Effect.gen(function* () {
    const routed = yield* kernel.startForwarding;
    if (!routed) {
      const detail =
        "alloco turned IP forwarding on, which its containers need. This host can now also route between its other networks: if it has any, restrict that in the host's firewall.";
      yield* logger.emit("network.forwarding.enabled", { detail }, "warn");
    }
    const live = yield* kernel.links;
    const { networks } = current;
    const [endpoints, gone] = [
      Arr.filter(current.endpoints, ({ veth }) => live.has(veth)),
      Arr.filter(current.endpoints, ({ veth }) => !live.has(veth)),
    ];
    const known = new Set<string>([
      ...Arr.map(networks, ({ bridge }) => bridge),
      ...Arr.map(endpoints, ({ veth }) => veth),
    ]);
    yield* kernel.enforce({ networks, endpoints });
    yield* kernel.removeLinks(Arr.filter([...live], (link) => !known.has(link)));
    yield* Effect.forEach(gone, forget, { concurrency: 1, discard: true });
    yield* save({ networks, endpoints });
    yield* Effect.forEach(networks, kernel.openBridge, { concurrency: 1, discard: true });
    yield* announce(current);
  });

  const repair = exclusively(
    Effect.gen(function* () {
      const isIntact = yield* kernel.intact(current);
      if (!isIntact) yield* kernel.enforce(current);
      yield* announce(current);
      yield* Effect.forEach(leaving, detach, { concurrency: 1, discard: true });
      return !isIntact;
    }),
  );

  yield* exclusively(recover);
  yield* repair.pipe(
    Effect.flatMap((repaired) =>
      repaired ? logger.emit("network.policy.repaired", {}, "warn") : Effect.void,
    ),
    Effect.catch(({ message }) =>
      logger.emit("network.policy.unverified", { reason: message }, "error"),
    ),
    Effect.withTracerEnabled(false),
    Effect.delay(repairInterval),
    Loops.forever,
    Background.forkScoped,
  );

  return {
    /**
     * Opens the network, and runs `record` before the host changes. Returns the path of the file to
     * use as `/etc/resolv.conf` in its containers.
     */
    ensureNetwork: Effect.fn("NetworkRuntime.ensureNetwork")(
      (spec: Topology.NetworkSpec, record: Effect.Effect<void, NetworkFailed> = Effect.void) =>
        exclusively(ensureNetwork(spec, record)),
    ),
    removeNetwork: Effect.fn("NetworkRuntime.removeNetwork")((key: string) =>
      exclusively(removeNetwork(key)),
    ),
    /**
     * Connects the network namespace of process `pid`, such as a container that `runc create` made
     * and `runc start` has not started. The firewall covers the container before its first packet.
     */
    attachPid: Effect.fn("NetworkRuntime.attachPid")(function* (
      pid: number,
      spec: Topology.EndpointSpec,
    ) {
      yield* refuseHostPorts(spec.ports ?? []);
      return yield* exclusively(attach(pid, spec));
    }),
    /** Does nothing for a container that is not attached. Its namespace may already be gone. */
    detach: Effect.fn("NetworkRuntime.detach")((container: string) =>
      exclusively(detach(container)),
    ),
    /** Puts back rules that something else removed. Returns whether it had to. */
    repair,
    topology: Effect.sync(() => current),
    forwardingRefused: kernel.forwardingRefused,
  };
});

export class NetworkRuntime extends Context.Service<NetworkRuntime>()("alloco/net/NetworkRuntime", {
  make,
}) {}

export const layerWithRelay = (options: Options) => Layer.effect(NetworkRuntime, make(options));

export const layer = (options: Options) =>
  layerWithRelay(options).pipe(Layer.provide(Layer.fresh(PortRelay.layer)));
