import * as Arr from "effect/Array";
import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { AddressRefused, InvalidNetwork, SubnetExhausted } from "./NetworkErrors.ts";

export const Ipv4 = Schema.String.pipe(Schema.brand("Ipv4"));
export type Ipv4 = typeof Ipv4.Type;
export const Ipv6 = Schema.String.pipe(Schema.brand("Ipv6"));
export type Ipv6 = typeof Ipv6.Type;
export const Mac = Schema.String.pipe(Schema.brand("Mac"));
export type Mac = typeof Mac.Type;

const PREFIX4 = 24;
const PREFIX6 = 64;
const GATEWAY_HOST = 1;
const FIRST_HOST = 2;
const LAST_HOST = 254;

/** A project's IPv4 `/24`, and the ULA `/64` whose host numbers follow the IPv4 ones. */
export const Subnet = Schema.Struct({
  ipv4: Schema.String,
  ipv6: Schema.NullOr(Schema.String),
}).pipe(Schema.brand("Subnet"));
export type Subnet = typeof Subnet.Type;

const invalid = (field: string, detail: string) => InvalidNetwork.make({ field, detail });

export const parse = (input: {
  readonly ipv4: string;
  readonly ipv6: string | null;
}): Result.Result<Subnet, InvalidNetwork> =>
  Result.gen(function* () {
    const four = yield* Result.mapError(IpNetwork.ipv4FromString(input.ipv4), () =>
      invalid("IPv4 subnet", `${input.ipv4} is not a network such as 10.42.1.0/24.`),
    );
    if (four.prefixLength !== PREFIX4 || !NetAddress.isPrivate(four.address)) {
      return yield* Result.fail(
        invalid("IPv4 subnet", `${input.ipv4} is not a private /24 network.`),
      );
    }
    if (input.ipv6 === null) return Subnet.make({ ipv4: IpNetwork.format(four), ipv6: null });
    const text = input.ipv6;
    const six = yield* Result.mapError(IpNetwork.ipv6FromString(text), () =>
      invalid("IPv6 subnet", `${text} is not a network such as fd0a:42:0:1::/64.`),
    );
    if (six.prefixLength !== PREFIX6 || !NetAddress.isUniqueLocal(six.address)) {
      return yield* Result.fail(
        invalid("IPv6 subnet", `${text} is not a unique local /64 network.`),
      );
    }
    return Subnet.make({ ipv4: IpNetwork.format(four), ipv6: IpNetwork.format(six) });
  });

const ipv4Bytes = (address: string) =>
  NetAddress.ipv4ToOctets(Result.getOrThrow(NetAddress.ipv4FromString(address)));

const baseOf = (cidr: string) => cidr.slice(0, cidr.indexOf("/"));

const ipv4At = (subnet: Subnet, host: number): Ipv4 => {
  const [a, b, c] = ipv4Bytes(baseOf(subnet.ipv4));
  return Ipv4.make(`${a}.${b}.${c}.${host}`);
};

const ipv6At = (subnet: Subnet, host: number): Ipv6 | null => {
  if (subnet.ipv6 === null) return null;
  const base = Result.getOrThrow(NetAddress.ipv6FromString(baseOf(subnet.ipv6)));
  const [a, b, c, d] = NetAddress.ipv6ToSegments(base);
  const address = Result.getOrThrow(NetAddress.ipv6FromSegments([a, b, c, d, 0, 0, 0, host]));
  return Ipv6.make(NetAddress.formatIp(address));
};

export const gatewayOf = (subnet: Subnet) => ({
  ipv4: ipv4At(subnet, GATEWAY_HOST),
  ipv6: ipv6At(subnet, GATEWAY_HOST),
});

export const contains = (subnet: Subnet, address: string): boolean =>
  Result.match(NetAddress.ipv4FromString(address), {
    onFailure: () => false,
    onSuccess: (ip) =>
      Result.match(IpNetwork.ipv4FromString(subnet.ipv4), {
        onFailure: () => false,
        onSuccess: (network) => IpNetwork.contains(network, ip),
      }),
  });

export const overlaps = (one: Subnet, other: Subnet): boolean =>
  one.ipv4 === other.ipv4 || (one.ipv6 !== null && one.ipv6 === other.ipv6);

const hex = (byte: number) => byte.toString(16).padStart(2, "0");

/** Locally administered and unique to the address, so a reused address keeps its neighbour entry. */
export const macOf = (address: Ipv4): Mac =>
  Mac.make(Arr.join(["02", "42", ...Arr.map(ipv4Bytes(address), hex)], ":"));

/** The address the kernel gives `mac` under `addrgenmode eui64` (RFC 4291, appendix A). */
export const linkLocalOf = (mac: Mac): Ipv6 => {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = Arr.map(mac.split(":"), (part) =>
    Number.parseInt(part, 16),
  );
  const host = [((a ^ 2) << 8) | b, (c << 8) | 0xff, 0xfe00 | d, (e << 8) | f] as const;
  const address = NetAddress.ipv6FromSegments([0xfe80, 0, 0, 0, ...host]);
  return Ipv6.make(NetAddress.formatIp(Result.getOrThrow(address)));
};

export interface Lease {
  readonly ipv4: Ipv4;
  readonly ipv6: Ipv6 | null;
  readonly mac: Mac;
}

const leaseOf = (subnet: Subnet, host: number): Lease => {
  const ipv4 = ipv4At(subnet, host);
  return { ipv4, ipv6: ipv6At(subnet, host), mac: macOf(ipv4) };
};

const isTaken = (lease: Lease, taken: ReadonlySet<string>, ipv4Only: boolean) =>
  taken.has(lease.ipv4) || (!ipv4Only && lease.ipv6 !== null && taken.has(lease.ipv6));

const requested = (
  subnet: Subnet,
  taken: ReadonlySet<string>,
  address: string,
  ipv4Only: boolean,
): Result.Result<Lease, AddressRefused> => {
  const refused = (reason: AddressRefused["reason"]) =>
    Result.fail(AddressRefused.make({ address, reason }));
  if (!contains(subnet, address)) return refused("outside-subnet");
  const host = ipv4Bytes(address)[3];
  if (host < FIRST_HOST || host > LAST_HOST) return refused("reserved");
  const candidate = leaseOf(subnet, host);
  return isTaken(candidate, taken, ipv4Only) ? refused("taken") : Result.succeed(candidate);
};

export const lease = (
  subnet: Subnet,
  taken: ReadonlySet<string>,
  address?: string,
  ipv4Only = false,
): Result.Result<Lease, AddressRefused | SubnetExhausted> =>
  address === undefined
    ? Option.match(
        Arr.findFirst(
          Arr.range(FIRST_HOST, LAST_HOST),
          (host) => !isTaken(leaseOf(subnet, host), taken, ipv4Only),
        ),
        {
          onNone: () => Result.fail(SubnetExhausted.make({ subnet: subnet.ipv4 })),
          onSome: (host) => Result.succeed(leaseOf(subnet, host)),
        },
      )
    : requested(subnet, taken, address, ipv4Only);
