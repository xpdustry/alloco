import * as Arr from "effect/Array";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Ipam from "./Ipam.ts";
import {
  type AddressRefused,
  InvalidNetwork,
  NetworkInUse,
  NetworkNotFound,
  NotAttached,
  PortTaken,
  type SubnetExhausted,
  SubnetTaken,
} from "./NetworkErrors.ts";
import * as Names from "./NetworkInterfaceNames.ts";

const Egress = Schema.Literals(["internet", "none"]);

export const Network = Schema.Struct({
  key: Schema.String,
  bridge: Names.BridgeName,
  subnet: Ipam.Subnet,
});
export type Network = typeof Network.Type;

const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }));

/** An IP address of the host, or `0.0.0.0` or `::` for every one of its family. */
const HostAddress = Schema.String.check(
  Schema.makeFilter((text) => Result.isSuccess(NetAddress.ipFromString(text))),
);

export const Publication = Schema.Struct({
  protocol: Schema.Literals(["tcp", "udp"]),
  hostIp: HostAddress,
  hostPort: Port,
  containerPort: Port,
});
export type Publication = typeof Publication.Type;

export const Endpoint = Schema.Struct({
  container: Schema.String,
  network: Schema.String,
  veth: Names.VethName,
  ipv4: Ipam.Ipv4,
  ipv6: Schema.NullOr(Ipam.Ipv6),
  mac: Ipam.Mac,
  egress: Egress,
  name: Schema.String,
  aliases: Schema.Array(Schema.String),
  ports: Schema.Array(Publication),
  namespace: Schema.NullOr(Schema.String),
});
export type Endpoint = typeof Endpoint.Type;

export const Topology = Schema.Struct({
  networks: Schema.Array(Network),
  endpoints: Schema.Array(Endpoint),
  /** Detached containers that still have an interface, a namespace or connections on the host. */
  removals: Schema.Array(Endpoint),
  /** `alloco` when alloco turned IPv4 forwarding on, so the host did not route before. */
  forwarding: Schema.Literals(["host", "alloco"]),
});
export type Topology = typeof Topology.Type;

export const empty: Topology = { networks: [], endpoints: [], removals: [], forwarding: "host" };

export interface NetworkSpec {
  readonly key: string;
  readonly ipv4: string;
  readonly ipv6: string | null;
}

export interface EndpointSpec {
  readonly container: string;
  readonly network: string;
  readonly name: string;
  readonly aliases?: ReadonlyArray<string>;
  /** The lowest free address of the subnet when omitted. */
  readonly ipv4?: string;
  /** Gives the container no IPv6 address on an IPv6 network. */
  readonly ipv4Only?: boolean;
  readonly egress: typeof Egress.Type;
  readonly ports?: ReadonlyArray<Publication>;
}

type Next<E, A> = Result.Result<{ readonly topology: Topology; readonly value: A }, E>;

export const networkOf = (topology: Topology, key: string) =>
  topology.networks.find((network) => network.key === key);

export const endpointOf = (topology: Topology, container: string) =>
  topology.endpoints.find((endpoint) => endpoint.container === container);

const sameSubnet = (one: Ipam.Subnet, other: Ipam.Subnet) =>
  one.ipv4 === other.ipv4 && one.ipv6 === other.ipv6;

const containersOn = (topology: Topology, key: string) =>
  Arr.flatMap(topology.endpoints, ({ network, container }) => (network === key ? [container] : []));

/** Adds the network. One with containers stays as it is, without the IPv6 it may now ask for. */
export const addNetwork = (
  topology: Topology,
  installation: string,
  spec: NetworkSpec,
): Next<InvalidNetwork | SubnetTaken | NetworkInUse, Network> =>
  Result.gen(function* () {
    const subnet = yield* Ipam.parse(spec);
    const existing = networkOf(topology, spec.key);
    const containers = containersOn(topology, spec.key);
    if (existing !== undefined) {
      const kept = containers.length > 0 && existing.subnet.ipv4 === subnet.ipv4;
      if (kept || sameSubnet(existing.subnet, subnet)) return { topology, value: existing };
      if (containers.length > 0) {
        return yield* Result.fail(NetworkInUse.make({ network: spec.key, containers }));
      }
    }
    const others = Arr.filter(topology.networks, (each) => each.key !== spec.key);
    const clash = others.find((each) => Ipam.overlaps(each.subnet, subnet));
    if (clash !== undefined) {
      return yield* Result.fail(SubnetTaken.make({ subnet: spec.ipv4, network: clash.key }));
    }
    const bridge = Names.bridgeOf(installation, spec.key);
    const network: Network = { key: spec.key, bridge, subnet };
    return { topology: { ...topology, networks: [...others, network] }, value: network };
  });

export const removeNetwork = (
  topology: Topology,
  key: string,
): Next<NetworkInUse, Network | undefined> => {
  const containers = containersOn(topology, key);
  if (containers.length > 0) {
    return Result.fail(NetworkInUse.make({ network: key, containers }));
  }
  const networks = Arr.filter(topology.networks, (network) => network.key !== key);
  return Result.succeed({ topology: { ...topology, networks }, value: networkOf(topology, key) });
};

const WILDCARDS = { ipv4: "0.0.0.0", ipv6: "::" } as const;

export const familyOf = (publication: Publication): "ipv4" | "ipv6" =>
  publication.hostIp.includes(":") ? "ipv6" : "ipv4";

export const isWildcard = (publication: Publication) =>
  publication.hostIp === WILDCARDS[familyOf(publication)];

const collide = (one: Publication, other: Publication) =>
  one.protocol === other.protocol &&
  one.hostPort === other.hostPort &&
  familyOf(one) === familyOf(other) &&
  (one.hostIp === other.hostIp || isWildcard(one) || isWildcard(other));

const canonical = (port: Publication): Publication => ({
  ...port,
  hostIp: NetAddress.formatIp(Result.getOrThrow(NetAddress.ipFromString(port.hostIp))),
});

const decodePublications = Schema.decodeUnknownResult(Schema.Array(Publication));

const publications = (
  endpoint: Pick<Endpoint, "container">,
  others: ReadonlyArray<Endpoint>,
  requested: ReadonlyArray<Publication>,
): Result.Result<ReadonlyArray<Publication>, InvalidNetwork | PortTaken> =>
  Result.gen(function* () {
    const decoded = yield* Result.mapError(decodePublications(requested), (error) =>
      InvalidNetwork.make({ field: "published port", detail: error.message }),
    );
    const ports = Arr.map(decoded, canonical);
    for (const [index, port] of ports.entries()) {
      const holder = ports.slice(0, index).some((other) => collide(other, port))
        ? endpoint.container
        : others.find((other) => other.ports.some((held) => collide(held, port)))?.container;
      if (holder !== undefined) {
        const { protocol, hostPort } = port;
        return yield* Result.fail(PortTaken.make({ protocol, hostPort, container: holder }));
      }
    }
    return ports;
  });

export interface Attached {
  readonly endpoint: Endpoint;
  readonly network: Network;
}

export const attach = (
  topology: Topology,
  installation: string,
  spec: EndpointSpec,
  namespace: string | null,
): Next<
  NetworkNotFound | AddressRefused | SubnetExhausted | InvalidNetwork | PortTaken,
  Attached
> =>
  Result.gen(function* () {
    const network = networkOf(topology, spec.network);
    if (network === undefined) {
      return yield* Result.fail(NetworkNotFound.make({ network: spec.network }));
    }
    const others = Arr.filter(topology.endpoints, (each) => each.container !== spec.container);
    const neighbours = Arr.filter(others, (each) => each.network === spec.network);
    const taken = new Set<string>(
      Arr.flatMap([...neighbours, ...topology.removals], (each) =>
        each.ipv6 === null ? [each.ipv4] : [each.ipv4, each.ipv6],
      ),
    );
    const lease = yield* Ipam.lease(network.subnet, taken, spec.ipv4, spec.ipv4Only === true);
    const ipv6 = spec.ipv4Only === true ? null : lease.ipv6;
    const ports = yield* publications(spec, others, spec.ports ?? []);
    const endpoint: Endpoint = {
      container: spec.container,
      network: spec.network,
      veth: Names.vethOf(installation, spec.container),
      ipv4: lease.ipv4,
      ipv6,
      mac: lease.mac,
      egress: spec.egress,
      name: spec.name,
      aliases: spec.aliases ?? [],
      ports,
      namespace,
    };
    const endpoints = [...others, endpoint];
    return { topology: { ...topology, endpoints }, value: { endpoint, network } };
  });

export const discard = (topology: Topology, endpoint: Endpoint): Topology => ({
  ...topology,
  endpoints: Arr.filter(topology.endpoints, (each) => each.container !== endpoint.container),
  removals: [...topology.removals, endpoint],
});

export const discarded = (topology: Topology, endpoint: Endpoint): Topology => ({
  ...topology,
  removals: Arr.filter(topology.removals, (each) => each.container !== endpoint.container),
});

export const detach = (
  topology: Topology,
  container: string,
): { readonly topology: Topology; readonly value: Endpoint | undefined } => {
  const endpoint = endpointOf(topology, container);
  return {
    topology: endpoint === undefined ? topology : discard(topology, endpoint),
    value: endpoint,
  };
};

export const publish = (
  topology: Topology,
  container: string,
  requested: ReadonlyArray<Publication>,
  replaces?: string,
): Next<NotAttached | InvalidNetwork | PortTaken, Endpoint> =>
  Result.gen(function* () {
    const found = endpointOf(topology, container);
    if (found === undefined) return yield* Result.fail(NotAttached.make({ container }));
    const others = Arr.filter(
      topology.endpoints,
      (each) => each.container !== container && each.container !== replaces,
    );
    const endpoint = { ...found, ports: yield* publications(found, others, requested) };
    const endpoints = Arr.map(topology.endpoints, (each) =>
      each.container === container
        ? endpoint
        : each.container === replaces
          ? { ...each, ports: [] }
          : each,
    );
    return { topology: { ...topology, endpoints }, value: endpoint };
  });
