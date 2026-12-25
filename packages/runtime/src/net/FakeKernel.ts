import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DnsServer, type Listener } from "./DnsServer.ts";
import { Kernel } from "./Kernel.ts";
import { DnsListenFailed, NetworkCommandFailed } from "./NetworkErrors.ts";
import { PortRelay, type Route } from "./PortRelay.ts";
import * as Topology from "./Topology.ts";

type Operation =
  | "save"
  | "removeLinks"
  | "openBridge"
  | "closeBridge"
  | "connect"
  | "raise"
  | "removeNamespace"
  | "enforce"
  | "forgetAddress"
  | "forgetPublication"
  | "serve";

type Enforced = Pick<Topology.Topology, "networks" | "endpoints">;

interface Shape {
  /** Every change, oldest first: `connect av-…`, `enforce`, `forgetPublication 10.42.1.2 udp/27015`. */
  readonly journal: Effect.Effect<ReadonlyArray<string>>;
  readonly links: Effect.Effect<ReadonlySet<string>>;
  readonly namespaces: Effect.Effect<ReadonlySet<string>>;
  readonly enforced: Effect.Effect<Enforced | undefined>;
  readonly listeners: Effect.Effect<ReadonlyArray<Listener>>;
  readonly relayed: Effect.Effect<ReadonlyArray<Route>>;
  readonly endContainer: (container: string) => Effect.Effect<void>;
  readonly endOnRaise: (container: string) => Effect.Effect<void>;
  readonly addLink: (name: string) => Effect.Effect<void>;
  readonly flush: Effect.Effect<void>;
  readonly failNext: (operation: Operation, onAttempt?: number) => Effect.Effect<void>;
  /** Kills alloco just before the operation. Nothing changes until a new process loads the state. */
  readonly crashOn: (operation: Operation) => Effect.Effect<void>;
}

export class FakeKernelControl extends Context.Service<FakeKernelControl, Shape>()(
  "alloco/net/FakeKernelControl",
) {}

const make = Effect.sync(() => {
  const journal: Array<string> = [];
  const links = new Set<string>();
  const namespaces = new Set<string>();
  const failing = new Map<Operation, number>();
  const crashing = new Set<Operation>();
  let crashed = false;
  const ending = new Set<string>();
  const listeners = new Map<string, Listener>();
  let saved = Topology.empty;
  let enforced: Enforced | undefined;
  let forwarding = false;
  let relayed: ReadonlyArray<Route> = [];

  const attempt = (operation: Operation, detail: string, apply: () => void) =>
    Effect.suspend(() => {
      if (crashing.delete(operation)) crashed = true;
      if (crashed) return Effect.die("alloco was killed");
      const remaining = failing.get(operation);
      if (remaining !== undefined) {
        if (remaining <= 1) {
          failing.delete(operation);
          const command = `${operation} ${detail}`;
          return NetworkCommandFailed.make({ command, exitCode: 1, detail: "injected" });
        }
        failing.set(operation, remaining - 1);
      }
      apply();
      return Effect.void;
    });

  const recorded = (operation: Operation, detail: string, apply: () => void) =>
    attempt(operation, detail, () => {
      apply();
      journal.push(detail === "" ? operation : `${operation} ${detail}`);
    });

  const kernel = Kernel.of({
    load: Effect.sync(() => {
      crashed = false;
      return saved;
    }),
    save: (topology) =>
      attempt("save", "", () => {
        saved = topology;
      }),
    startForwarding: Effect.sync(() => {
      const before = forwarding;
      forwarding = true;
      return before;
    }),
    links: Effect.sync(() => new Set(links)),
    removeLinks: (names) =>
      attempt("removeLinks", names.join(" "), () => {
        for (const name of names) if (links.delete(name)) journal.push(`removeLink ${name}`);
      }),
    openBridge: ({ bridge, subnet }) =>
      Effect.as(
        recorded("openBridge", `${bridge} ${subnet.ipv4}`, () => links.add(bridge)),
        `/run/alloco-fake/${bridge}/resolv.conf`,
      ),
    closeBridge: ({ bridge }) => recorded("closeBridge", bridge, () => links.delete(bridge)),
    connect: ({ veth }, _network, namespace) =>
      recorded("connect", veth, () => {
        links.add(veth);
        if (namespace._tag === "Named") namespaces.add(namespace.name);
      }),
    raise: (names) =>
      Effect.suspend(() => {
        for (const name of names) if (ending.delete(name)) links.delete(name);
        const gone = names.find((name) => !links.has(name));
        return gone === undefined
          ? recorded("raise", names.join(" "), () => undefined)
          : NetworkCommandFailed.make({ command: `raise ${gone}`, exitCode: 1, detail: "missing" });
      }),
    removeNamespace: (name) => recorded("removeNamespace", name, () => namespaces.delete(name)),
    enforce: ({ networks, endpoints }) =>
      recorded("enforce", "", () => {
        enforced = { networks, endpoints };
      }),
    intact: ({ networks, endpoints }) =>
      Effect.sync(() => enforced?.networks === networks && enforced.endpoints === endpoints),
    forgetAddress: (address) => recorded("forgetAddress", address, () => undefined),
    forgetPublication: (address, { protocol, hostPort }) =>
      recorded("forgetPublication", `${address} ${protocol}/${hostPort}`, () => undefined),
  });

  const dns = DnsServer.of({
    serve: (listener) =>
      attempt("serve", listener.address, () => {
        if (!listeners.has(listener.network)) listeners.set(listener.network, listener);
      }).pipe(
        Effect.mapError(({ detail }) =>
          DnsListenFailed.make({ address: listener.address, detail }),
        ),
      ),
    stop: (network) =>
      Effect.sync(() => {
        listeners.delete(network);
      }),
  });

  const relay = PortRelay.of({
    settle: (routes) =>
      Effect.sync(() => {
        relayed = routes;
      }),
  });

  const control = FakeKernelControl.of({
    journal: Effect.sync(() => [...journal]),
    links: Effect.sync(() => new Set(links)),
    namespaces: Effect.sync(() => new Set(namespaces)),
    enforced: Effect.sync(() => enforced),
    listeners: Effect.sync(() => [...listeners.values()]),
    relayed: Effect.sync(() => relayed),
    endContainer: (container) =>
      Effect.sync(() => {
        const endpoint = Topology.endpointOf(saved, container);
        if (endpoint !== undefined) links.delete(endpoint.veth);
      }),
    endOnRaise: (container) =>
      Effect.sync(() => {
        const endpoint = Topology.endpointOf(saved, container);
        if (endpoint !== undefined) ending.add(endpoint.veth);
      }),
    addLink: (name) =>
      Effect.sync(() => {
        links.add(name);
      }),
    flush: Effect.sync(() => {
      enforced = undefined;
    }),
    failNext: (operation, onAttempt = 1) =>
      Effect.sync(() => {
        failing.set(operation, onAttempt);
      }),
    crashOn: (operation) =>
      Effect.sync(() => {
        crashing.add(operation);
      }),
  });

  return { kernel, dns, relay, control };
});

export const layer = Layer.effectContext(
  Effect.map(make, ({ kernel, dns, relay, control }) =>
    Context.make(Kernel, kernel).pipe(
      Context.add(DnsServer, dns),
      Context.add(PortRelay, relay),
      Context.add(FakeKernelControl, control),
    ),
  ),
);
