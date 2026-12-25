import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

import * as Ipam from "./Ipam.ts";
import * as Names from "./NetworkInterfaceNames.ts";
import type { Endpoint, Network } from "./Topology.ts";

export const Link = Schema.Struct({
  ifname: Schema.String,
  ifalias: Schema.optionalKey(Schema.String),
});
export type Link = typeof Link.Type;

export interface LinkOptions {
  readonly installation: string;
  readonly mtu: number;
  /** False on a host booted with IPv6 off, where the kernel refuses IPv6 link settings. */
  readonly hostIpv6: boolean;
}

export const bridgeUp = (
  { bridge, subnet }: Network,
  exists: boolean,
  { installation, mtu, hostIpv6 }: LinkOptions,
): ReadonlyArray<string> => {
  const gateway = Ipam.gatewayOf(subnet);
  // A bridge without a fixed address takes the lowest of its ports', which changes as they come.
  const mac = Ipam.macOf(gateway.ipv4);
  return [
    ...(exists ? [] : [`link add name ${bridge} address ${mac} mtu ${mtu} type bridge`]),
    `link set dev ${bridge} alias ${Names.ownerAlias(installation)}`,
    ...(hostIpv6
      ? [`link set dev ${bridge} addrgenmode ${gateway.ipv6 === null ? "none" : "eui64"}`]
      : []),
    `addr replace ${gateway.ipv4}/24 dev ${bridge}`,
    ...(gateway.ipv6 === null ? [] : [`addr replace ${gateway.ipv6}/64 dev ${bridge} nodad`]),
  ];
};

export const vethAdd = (
  endpoint: Endpoint,
  bridge: string,
  namespacePath: string,
  { installation, mtu, hostIpv6 }: LinkOptions,
): ReadonlyArray<string> => [
  `link add name ${endpoint.veth} mtu ${mtu} master ${bridge} type veth peer name ${Names.CONTAINER_INTERFACE} netns ${namespacePath} address ${endpoint.mac} mtu ${mtu}`,
  `link set dev ${endpoint.veth} alias ${Names.ownerAlias(installation)}`,
  ...(hostIpv6 ? [`link set dev ${endpoint.veth} addrgenmode none`] : []),
];

export const containerUp = (
  endpoint: Endpoint,
  gateway: ReturnType<typeof Ipam.gatewayOf>,
): ReadonlyArray<string> => {
  const dev = `dev ${Names.CONTAINER_INTERFACE}`;
  const six = endpoint.ipv6 !== null && gateway.ipv6 !== null;
  return Arr.flatten([
    ["link set dev lo up", `addr add ${endpoint.ipv4}/24 ${dev}`],
    six ? [`link set ${dev} addrgenmode eui64`, `addr add ${endpoint.ipv6}/64 ${dev} nodad`] : [],
    [`link set ${dev} up`, `route add default via ${gateway.ipv4} ${dev}`],
    six ? [`route add default via ${gateway.ipv6} ${dev}`] : [],
  ]);
};

export const resolvConf = (subnet: Ipam.Subnet) =>
  `nameserver ${Ipam.gatewayOf(subnet).ipv4}\noptions ndots:0\n`;
