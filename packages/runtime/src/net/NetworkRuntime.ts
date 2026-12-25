import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { Host } from "#host/Host.ts";

import { DnsRegistry } from "./DnsRegistry.ts";
import { DnsServer } from "./DnsServer.ts";
import * as Ipam from "./Ipam.ts";
import { Kernel } from "./Kernel.ts";
import type { Namespace } from "./Netns.ts";
import {
  type AddressRefused,
  type HostFailure,
  type InvalidNetwork,
  type NetworkInUse,
  type NetworkNotFound,
  type NotAttached,
  PortTaken,
  RollbackFailed,
  type SubnetExhausted,
  type SubnetTaken,
} from "./NetworkErrors.ts";
import type { VethName } from "./NetworkInterfaceNames.ts";
import * as PortRelay from "./PortRelay.ts";
import * as Topology from "./Topology.ts";

interface OpenNetwork {
  readonly key: string;
  readonly bridge: string;
  readonly gateway: { readonly ipv4: Ipam.Ipv4; readonly ipv6: Ipam.Ipv6 | null };
  /** Bind this read-only over `/etc/resolv.conf` in every container of the network. */
  readonly resolvConfPath: string;
}

interface Attachment {
  readonly container: string;
  readonly ipv4: Ipam.Ipv4;
  readonly ipv6: Ipam.Ipv6 | null;
  readonly mac: Ipam.Mac;
  readonly veth: VethName;
}

type AttachFailure =
  | NetworkNotFound
  | AddressRefused
  | SubnetExhausted
  | InvalidNetwork
  | PortTaken
  | HostFailure;

interface Shape {
  readonly ensureNetwork: (
    spec: Topology.NetworkSpec,
  ) => Effect.Effect<OpenNetwork, InvalidNetwork | SubnetTaken | NetworkInUse | HostFailure>;
  readonly removeNetwork: (key: string) => Effect.Effect<void, NetworkInUse | HostFailure>;
  /**
   * Connects the network namespace of process `pid`, such as a container that `runc create` made
   * and `runc start` has not started. The firewall covers the container before its first packet.
   */
  readonly attachPid: (
    pid: number,
    spec: Topology.EndpointSpec,
  ) => Effect.Effect<Attachment, AttachFailure>;
  /** Connects `/run/netns/<name>`, created when missing. `detach` removes it. */
  readonly attachNamed: (
    name: string,
    spec: Topology.EndpointSpec,
  ) => Effect.Effect<Attachment, AttachFailure>;
  /**
   * Does nothing for a container that is not attached. Its namespace may already be gone. When the
   * host refuses a step, the container stays detached and the rest is tried again later.
   */
  readonly detach: (container: string) => Effect.Effect<void, HostFailure>;
  /**
   * Sets the container's published ports. `replaces` names the container that gives up all of its
   * own in the same transaction, so a port always leads to exactly one of the two. Its open TCP
   * connections last until it detaches.
   */
  readonly publish: (
    container: string,
    ports: ReadonlyArray<Topology.Publication>,
    options?: { readonly replaces?: string },
  ) => Effect.Effect<void, NotAttached | InvalidNetwork | PortTaken | HostFailure>;
  readonly prune: (keep: ReadonlySet<string>) => Effect.Effect<void, HostFailure>;
  /** Puts back firewall and routing rules that something else removed. Returns whether it had to. */
  readonly repair: Effect.Effect<boolean, HostFailure>;
  readonly topology: Effect.Effect<Topology.Topology>;
}

export class NetworkRuntime extends Context.Service<NetworkRuntime, Shape>()(
  "alloco/net/NetworkRuntime",
) {}

export interface Options {
  readonly installation: string;
  readonly repairInterval?: Duration.Input;
}

const REPAIR_INTERVAL = Duration.seconds(5);
type Held<S> = Lease.Locked<typeof LockOrder.Locks.networkTopology, void, S>;

const attachmentOf = ({ container, ipv4, ipv6, mac, veth }: Topology.Endpoint): Attachment => ({
  container,
  ipv4,
  ipv6,
  mac,
  veth,
});

const samePort = (one: Topology.Publication) => (other: Topology.Publication) =>
  one.protocol === other.protocol &&
  one.hostIp === other.hostIp &&
  one.hostPort === other.hostPort &&
  one.containerPort === other.containerPort;

/**
 * The UDP ports `before` led to a container that `next` no longer leads there. A client that keeps
 * sending never starts a new flow. A TCP connection may finish on the container that accepted it.
 */
const lostUdpPorts = (before: Topology.Topology, next: Topology.Topology) =>
  Arr.flatMap(before.endpoints, ({ container, ipv4, ipv6, ports }) => {
    const kept = Topology.endpointOf(next, container)?.ports ?? [];
    return Arr.flatMap(ports, (port) => {
      const address = Topology.familyOf(port) === "ipv6" ? ipv6 : ipv4;
      return port.protocol === "tcp" || address === null || kept.some(samePort(port))
        ? []
        : [{ address, port }];
    });
  });

const make = Effect.fn("NetworkRuntime.make")(function* (options: Options) {
  const kernel = yield* Kernel;
  const host = yield* Host;
  const registry = yield* DnsRegistry;
  const dns = yield* DnsServer;
  const relay = yield* PortRelay.PortRelay;
  const logger = yield* Logger;
  const lock = yield* Lease.mutex(LockOrder.Locks.networkTopology);
  let current = yield* kernel.load;

  /** Saved before the kernel changes, so a crash leaves no interface this file does not name. */
  const adopt = Effect.fnUntraced(function* <S extends Lease.Lifetime>(
    held: Held<S>,
    next: Topology.Topology,
  ) {
    yield* held.value;
    yield* kernel.save(next);
    current = next;
  });

  const settle = Effect.fn("NetworkRuntime.settle")(function* (topology: Topology.Topology) {
    yield* kernel.enforce(topology);
    yield* registry.replace(topology.endpoints);
    yield* relay.settle(PortRelay.routesOf(topology));
  });

  const serve = (network: Topology.Network) =>
    dns.serve({
      network: network.key,
      address: Ipam.gatewayOf(network.subnet).ipv4,
      accepts: (client) => Ipam.contains(network.subnet, client),
    });

  const open = Effect.fnUntraced(function* (network: Topology.Network) {
    const resolvConfPath = yield* kernel.openBridge(network);
    yield* kernel.raise([network.bridge]);
    yield* serve(network);
    return resolvConfPath;
  });

  const close = (network: Topology.Network) =>
    Effect.andThen(dns.stop(network.key), kernel.closeBridge(network));

  const disconnect = Effect.fnUntraced(function* (endpoint: Topology.Endpoint) {
    yield* kernel.removeLinks([endpoint.veth]);
    if (endpoint.namespace !== null) yield* kernel.removeNamespace(endpoint.namespace);
    yield* kernel.forgetAddress(endpoint.ipv4);
    if (endpoint.ipv6 !== null) yield* kernel.forgetAddress(endpoint.ipv6);
  });

  const finishRemovals = <S extends Lease.Lifetime>(
    held: Held<S>,
    which: (removal: Topology.Endpoint) => boolean,
  ) =>
    Effect.forEach(
      Arr.filter(current.removals, which),
      (removal) =>
        Effect.andThen(
          disconnect(removal),
          Effect.suspend(() => adopt(held, Topology.discarded(current, removal))),
        ),
      { concurrency: 1, discard: true },
    );

  const exclusively = <A, E>(use: Lease.Use<typeof LockOrder.Locks.networkTopology, void, A, E>) =>
    lock.use<A, E>((held) => Effect.uninterruptible(use(held)));

  const change = Effect.fnUntraced(function* <S extends Lease.Lifetime, A, E, B>(
    held: Held<S>,
    steps: {
      readonly to: (
        topology: Topology.Topology,
      ) => Result.Result<{ readonly topology: Topology.Topology; readonly value: A }, E>;
      readonly apply: (
        value: A,
        next: Topology.Topology,
        before: Topology.Topology,
      ) => Effect.Effect<B, HostFailure>;
      readonly previous?: (value: A, before: Topology.Topology) => Topology.Topology;
      readonly undo?: (
        value: A,
        before: Topology.Topology,
        settled: boolean,
      ) => Effect.Effect<void, HostFailure, S>;
    },
  ) {
    const before = current;
    const { topology, value } = yield* Effect.fromResult(steps.to(before));
    const previous = steps.previous?.(value, before) ?? before;
    const restore = Effect.gen(function* () {
      const adopted = yield* Effect.result(adopt(held, previous));
      const settled = yield* Effect.result(settle(previous));
      const undone = yield* Effect.result(
        Effect.suspend(() => steps.undo?.(value, before, Result.isSuccess(settled)) ?? Effect.void),
      );
      return [adopted, settled, undone] as const;
    });
    yield* adopt(held, topology);
    return yield* steps.apply(value, topology, before).pipe(
      Effect.catchCause((cause) =>
        Effect.flatMap(restore, (restored) => {
          const failures = Arr.map(Arr.getFailures(restored), ({ message }) => message);
          if (failures.length === 0) return Effect.failCause(cause);
          const reasons = Arr.map(Cause.prettyErrors(cause), ({ message }) => message);
          return RollbackFailed.make({ change: Arr.join(reasons, " "), rollback: failures });
        }),
      ),
    );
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
    const { protocol, hostPort } = clash;
    return yield* PortTaken.make({ protocol, hostPort, container: null });
  });

  const ensureNetwork: Shape["ensureNetwork"] = Effect.fn("NetworkRuntime.ensureNetwork")((spec) =>
    exclusively((held) =>
      change(held, {
        to: (topology) => Topology.addNetwork(topology, options.installation, spec),
        apply: Effect.fnUntraced(function* (network, next, before) {
          const known = Topology.networkOf(before, spec.key);
          if (known !== undefined && known !== network) yield* close(known);
          yield* settle(next);
          const resolvConfPath = yield* open(network);
          const { key, bridge, subnet } = network;
          return { key, bridge, gateway: Ipam.gatewayOf(subnet), resolvConfPath };
        }),
        undo: Effect.fnUntraced(function* (network, before) {
          const known = Topology.networkOf(before, spec.key);
          if (known === network) return;
          yield* close(network);
          if (known !== undefined) yield* open(known);
        }),
      }),
    ),
  );

  const removeNetwork: Shape["removeNetwork"] = Effect.fn("NetworkRuntime.removeNetwork")((key) =>
    exclusively((held) =>
      change(held, {
        to: (topology) => Topology.removeNetwork(topology, key),
        apply: (network, next) =>
          network === undefined ? Effect.void : Effect.andThen(close(network), settle(next)),
        undo: (network) => (network === undefined ? Effect.void : Effect.asVoid(open(network))),
      }),
    ),
  );

  const disconnectContainer = Effect.fnUntraced(function* <S extends Lease.Lifetime>(
    held: Held<S>,
    container: string,
  ) {
    yield* change(held, {
      to: (topology) => Result.succeed(Topology.detach(topology, container)),
      apply: (endpoint, next) => (endpoint === undefined ? Effect.void : settle(next)),
    });
    yield* finishRemovals(held, (removal) => removal.container === container);
  });

  const detach: Shape["detach"] = Effect.fn("NetworkRuntime.detach")((container) =>
    exclusively((held) => disconnectContainer(held, container)),
  );

  const attach = Effect.fn("NetworkRuntime.attach")(function* (
    namespace: Namespace,
    spec: Topology.EndpointSpec,
  ) {
    yield* refuseHostPorts(spec.ports ?? []);
    const name = namespace._tag === "Named" ? namespace.name : null;
    return yield* exclusively((held) =>
      Effect.gen(function* () {
        yield* disconnectContainer(held, spec.container);
        yield* finishRemovals(held, (removal) => name !== null && removal.namespace === name);
        return yield* change(held, {
          to: (topology) => Topology.attach(topology, options.installation, spec, name),
          apply: Effect.fnUntraced(function* ({ endpoint, network }, next) {
            yield* kernel.connect(endpoint, network, namespace);
            yield* settle(next);
            yield* kernel.raise([endpoint.veth]);
            return attachmentOf(endpoint);
          }),
          previous: ({ endpoint }, before) => Topology.discard(before, endpoint),
          undo: ({ endpoint }, _before, settled) =>
            settled
              ? finishRemovals(held, (removal) => removal.container === endpoint.container)
              : Effect.void,
        });
      }),
    );
  });

  const publish: Shape["publish"] = Effect.fn("NetworkRuntime.publish")(
    function* (container, ports, given) {
      yield* refuseHostPorts(ports);
      yield* exclusively((held) =>
        change(held, {
          to: (topology) => Topology.publish(topology, container, ports, given?.replaces),
          apply: (_endpoint, next, before) =>
            Effect.andThen(
              settle(next),
              Effect.forEach(
                lostUdpPorts(before, next),
                ({ address, port }) => kernel.forgetPublication(address, port),
                { concurrency: 1, discard: true },
              ),
            ),
        }),
      );
    },
  );

  const unavailable = (network: Topology.Network) => (failure: HostFailure) =>
    logger.emit(
      "network.dns.unavailable",
      { network: network.key, reason: failure.message },
      "error",
    );

  // One address that something else listens on must not stop the node from starting.
  const serveAll = (networks: ReadonlyArray<Topology.Network>) =>
    Effect.forEach(networks, (network) => Effect.catch(serve(network), unavailable(network)), {
      concurrency: 1,
      discard: true,
    });

  const retryRemovals = <S extends Lease.Lifetime>(held: Held<S>) =>
    Effect.forEach(
      current.removals,
      ({ container }) =>
        Effect.catch(
          finishRemovals(held, (removal) => removal.container === container),
          (failure) =>
            logger.emit(
              "network.removal.unfinished",
              { container, reason: failure.message },
              "error",
            ),
        ),
      { concurrency: 1, discard: true },
    );

  /** A container may end while alloco starts, and its interface goes with it. */
  const raiseIfPresent = (veth: VethName) =>
    Effect.catch(kernel.raise([veth]), (failure) =>
      Effect.flatMap(kernel.links, (live) => (live.has(veth) ? Effect.fail(failure) : Effect.void)),
    );

  const recover = exclusively((held) =>
    Effect.gen(function* () {
      const routed = yield* kernel.startForwarding;
      const live = yield* kernel.links;
      const [endpoints, gone] = Arr.partition(current.endpoints, (endpoint) =>
        live.has(endpoint.veth) ? Result.succeed(endpoint) : Result.fail(endpoint),
      );
      const { networks } = current;
      const removals = [...current.removals, ...gone];
      const bridges = Arr.map(networks, ({ bridge }) => bridge);
      const veths = Arr.map(endpoints, ({ veth }) => veth);
      const known = new Set<string>([
        ...bridges,
        ...veths,
        ...Arr.map(removals, ({ veth }) => veth),
      ]);
      yield* adopt(held, {
        networks,
        endpoints,
        removals,
        forwarding: routed ? current.forwarding : "alloco",
      });
      yield* kernel.removeLinks(Arr.filter([...live], (link) => !known.has(link)));
      yield* Effect.forEach(networks, (network) => kernel.openBridge(network), {
        concurrency: 1,
        discard: true,
      });
      yield* settle(current);
      yield* retryRemovals(held);
      yield* kernel.raise(bridges);
      yield* Effect.forEach(veths, raiseIfPresent, { concurrency: 1, discard: true });
      yield* serveAll(networks);
    }),
  );

  const repair = exclusively((held) =>
    Effect.gen(function* () {
      yield* serveAll(current.networks);
      const intact = yield* kernel.intact(current);
      if (!intact) yield* kernel.enforce(current);
      yield* relay.settle(PortRelay.routesOf(current));
      yield* retryRemovals(held);
      return !intact;
    }),
  );

  const repairPass = repair.pipe(
    Effect.flatMap((repaired) =>
      repaired ? logger.emit("network.policy.repaired", {}, "warn") : Effect.void,
    ),
    Effect.catch((failure) =>
      logger.emit("network.policy.unverified", { reason: failure.message }, "error"),
    ),
    Effect.withTracerEnabled(false),
  );

  yield* recover;
  yield* repairPass.pipe(
    Effect.delay(options.repairInterval ?? REPAIR_INTERVAL),
    Loops.forever,
    Background.forkScoped,
  );

  return NetworkRuntime.of({
    ensureNetwork,
    removeNetwork,
    attachPid: (pid, spec) => attach({ _tag: "Process", pid }, spec),
    attachNamed: (name, spec) => attach({ _tag: "Named", name }, spec),
    detach,
    publish,
    prune: Effect.fn("NetworkRuntime.prune")(function* (keep) {
      const gone = Arr.filter(current.endpoints, ({ container }) => !keep.has(container));
      yield* Effect.forEach(gone, ({ container }) => detach(container), {
        concurrency: 1,
        discard: true,
      });
    }),
    repair,
    topology: Effect.sync(() => current),
  });
});

export const layer = (options: Options) => Layer.effect(NetworkRuntime, make(options));
