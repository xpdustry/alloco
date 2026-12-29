/** Which networks and containers exist, with their addresses and ports. */
import * as Arr from "effect/Array";
import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { InvalidNetwork, NetworkConflict, NetworkNotFound } from "./NetworkErrors.ts";
import * as Names from "./NetworkInterfaceNames.ts";

/** A project's IPv4 `/24`, and the ULA `/64` whose host numbers follow the IPv4 ones. */
const Subnet = Schema.Struct({ ipv4: Schema.String, ipv6: Schema.NullOr(Schema.String) });
type Subnet = typeof Subnet.Type;

export const Network = Schema.Struct({
  key: Schema.String,
  bridge: Names.BridgeName,
  subnet: Subnet,
});
export type Network = typeof Network.Type;

const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }));

export const Publication = Schema.Struct({
  protocol: Schema.Literals(["tcp", "udp"]),
  /** An IP address of the host, or `0.0.0.0` or `::` for every one of its family. */
  hostIp: Schema.String.check(
    Schema.makeFilter((text) => Result.isSuccess(NetAddress.ipFromString(text))),
  ),
  hostPort: Port,
  containerPort: Port,
});
export type Publication = typeof Publication.Type;

export const Endpoint = Schema.Struct({
  container: Schema.String,
  network: Schema.String,
  veth: Names.VethName,
  ipv4: Schema.String,
  ipv6: Schema.NullOr(Schema.String),
  mac: Schema.String,
  name: Schema.String,
  aliases: Schema.Array(Schema.String),
  ports: Schema.Array(Publication),
});
export type Endpoint = typeof Endpoint.Type;

export const Topology = Schema.Struct({
  networks: Schema.Array(Network),
  endpoints: Schema.Array(Endpoint),
});
export type Topology = typeof Topology.Type;

export const empty: Topology = { networks: [], endpoints: [] };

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
  readonly ports?: ReadonlyArray<Publication>;
}

const conflict = (detail: string) => Result.fail(NetworkConflict.make({ detail }));
const invalid = (detail: string) => Result.fail(InvalidNetwork.make({ detail }));

export const networkOf = (topology: Topology, key: string) =>
  topology.networks.find((network) => network.key === key);

export const endpointOf = (topology: Topology, container: string) =>
  topology.endpoints.find((endpoint) => endpoint.container === container);

const GATEWAY_HOST = 1;
const HOSTS = Arr.range(2, 254);

const addressOf = ({ ipv4, ipv6 }: Subnet, host: number) => ({
  ipv4: `${ipv4.slice(0, ipv4.lastIndexOf(".") + 1)}${host}`,
  // The text of a `/64` always ends with `::`.
  ipv6: ipv6 === null ? null : `${ipv6.slice(0, ipv6.indexOf("/"))}${host.toString(16)}`,
});

export const gatewayOf = ({ subnet }: Network) => addressOf(subnet, GATEWAY_HOST);

/** Locally administered and unique to the address, so a reused address keeps its neighbour entry. */
export const macOf = (ipv4: string) =>
  ["02", "42", ...ipv4.split(".").map((byte) => Number(byte).toString(16).padStart(2, "0"))].join(
    ":",
  );

const subnetOf = ({ ipv4, ipv6 }: NetworkSpec): Result.Result<Subnet, InvalidNetwork> => {
  const four = Result.getOrUndefined(IpNetwork.ipv4FromString(ipv4));
  if (four?.prefixLength !== 24 || !NetAddress.isPrivate(four.address)) {
    return invalid(`${ipv4} is not a private /24 network, such as 10.42.1.0/24.`);
  }
  if (ipv6 === null) return Result.succeed({ ipv4: IpNetwork.format(four), ipv6 });
  const six = Result.getOrUndefined(IpNetwork.ipv6FromString(ipv6));
  if (six?.prefixLength !== 64 || !NetAddress.isUniqueLocal(six.address)) {
    return invalid(`${ipv6} is not a unique local /64 network, such as fd0a:42:0:1::/64.`);
  }
  return Result.succeed({ ipv4: IpNetwork.format(four), ipv6: IpNetwork.format(six) });
};

const inUse = (topology: Topology, key: string) => {
  const containers = Arr.filter(topology.endpoints, ({ network }) => network === key);
  if (containers.length === 0) return Result.void;
  const names = Arr.map(containers, ({ container }) => container).join(", ");
  return conflict(`The network ${key} still has containers: ${names}. Detach them first.`);
};

export const removeNetwork = (topology: Topology, key: string) =>
  Result.map(inUse(topology, key), (): Topology => ({
    ...topology,
    networks: Arr.filter(topology.networks, (network) => network.key !== key),
  }));

/** Adds the network. One with containers stays as it is, without the IPv6 it may now ask for. */
export const addNetwork = (topology: Topology, installation: string, spec: NetworkSpec) =>
  Result.gen(function* () {
    const subnet = yield* subnetOf(spec);
    const known = networkOf(topology, spec.key);
    if (known?.subnet.ipv4 === subnet.ipv4) {
      const isUsed = topology.endpoints.some(({ network }) => network === spec.key);
      if (isUsed || known.subnet.ipv6 === subnet.ipv6) return { topology, network: known };
    }
    const others = yield* removeNetwork(topology, spec.key);
    const clash = others.networks.find(
      ({ subnet: { ipv4, ipv6 } }) =>
        ipv4 === subnet.ipv4 || (ipv6 !== null && ipv6 === subnet.ipv6),
    );
    if (clash !== undefined) {
      return yield* conflict(
        `The subnet ${spec.ipv4} overlaps network ${clash.key}. Choose another subnet.`,
      );
    }
    const bridge = Names.bridgeOf(installation, spec.key);
    const network: Network = { key: spec.key, bridge, subnet };
    return { topology: { ...others, networks: [...others.networks, network] }, network };
  });

export const familyOf = ({ hostIp }: Publication) => (hostIp.includes(":") ? "ipv6" : "ipv4");

export const isWildcard = ({ hostIp }: Publication) => hostIp === "0.0.0.0" || hostIp === "::";

const collide = (one: Publication, other: Publication) =>
  one.protocol === other.protocol &&
  one.hostPort === other.hostPort &&
  familyOf(one) === familyOf(other) &&
  (one.hostIp === other.hostIp || isWildcard(one) || isWildcard(other));

const decodePublications = Schema.decodeUnknownResult(Schema.Array(Publication));

/** The ports with each address in its one canonical spelling, once none of them is taken. */
const publicationsOf = (spec: EndpointSpec, others: ReadonlyArray<Endpoint>) =>
  Result.gen(function* () {
    const decoded = yield* Result.mapError(decodePublications(spec.ports ?? []), ({ message }) =>
      InvalidNetwork.make({ detail: `The published ports are not valid. ${message}` }),
    );
    const ports = Arr.map(decoded, (port) => ({
      ...port,
      hostIp: NetAddress.formatIp(NetAddress.ipFromStringUnsafe(port.hostIp)),
    }));
    for (const [index, port] of ports.entries()) {
      const holder = [...others, { container: spec.container, ports: ports.slice(0, index) }].find(
        (other) => other.ports.some((held) => collide(held, port)),
      );
      if (holder !== undefined) {
        return yield* conflict(
          `Host port ${port.hostPort}/${port.protocol} is used by container ${holder.container}. Choose another port.`,
        );
      }
    }
    return ports;
  });

export const attach = (topology: Topology, installation: string, spec: EndpointSpec) =>
  Result.gen(function* () {
    const network = networkOf(topology, spec.network);
    if (network === undefined) {
      return yield* Result.fail(NetworkNotFound.make({ network: spec.network }));
    }
    const { endpoints: others } = detach(topology, spec.container);
    const taken = new Set(Arr.map(others, ({ ipv4 }) => ipv4));
    const address = Arr.map(HOSTS, (host) => addressOf(network.subnet, host)).find(
      ({ ipv4 }) => !taken.has(ipv4) && (spec.ipv4 === undefined || spec.ipv4 === ipv4),
    );
    if (address === undefined) {
      return yield* conflict(
        spec.ipv4 === undefined
          ? `The subnet ${network.subnet.ipv4} has no free address. Remove a container first.`
          : `The address ${spec.ipv4} is taken, reserved or outside ${network.subnet.ipv4}.`,
      );
    }
    const endpoint: Endpoint = {
      container: spec.container,
      network: spec.network,
      veth: Names.vethOf(installation, spec.container),
      ipv4: address.ipv4,
      ipv6: spec.ipv4Only === true ? null : address.ipv6,
      mac: macOf(address.ipv4),
      name: spec.name,
      aliases: spec.aliases ?? [],
      ports: yield* publicationsOf(spec, others),
    };
    return { topology: { ...topology, endpoints: [...others, endpoint] }, endpoint, network };
  });

export const detach = (topology: Topology, container: string): Topology => ({
  ...topology,
  endpoints: Arr.filter(topology.endpoints, (endpoint) => endpoint.container !== container),
});
