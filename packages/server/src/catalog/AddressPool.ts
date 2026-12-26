/**
 * The private IPv4 `/16` alloco cuts into project `/24`s (`ALLOCO_ADDRESS_POOL`), and the companion
 * ULA `/64` each project subnet derives.
 *
 * A project keeps the subnet it was made with: changing the pool on a live node only moves where new
 * projects go, and the old networks stay as they are.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

export interface Pool {
  /** The pool's first two octets. */
  readonly a: number;
  readonly b: number;
}

export const DEFAULT: Pool = { a: 10, b: 42 };

export const AddressPool = Context.Reference<Pool>("alloco/catalog/AddressPool", {
  defaultValue: () => DEFAULT,
});

/** Project slots, the third octet: `.0` stays unused, and `.255` is the builds network's. */
export const FIRST_SLOT = 1;
export const LAST_SLOT = 254;

export const buildsSubnet = ({ a, b }: Pool) => `${a}.${b}.255.0/24`;

const OCTET = /^(?:0|[1-9]\d{0,2})$/u;

/** RFC 1918: `10.0.0.0/8`, `172.16.0.0/12` and `192.168.0.0/16`. */
const isPrivate = (a: number, b: number) =>
  a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);

/** Parses a private IPv4 `/16` network address, such as `10.42.0.0/16`. */
export const parse = (text: string): Result.Result<Pool, string> => {
  const [address, prefix, ...rest] = text.split("/");
  const octets = (address ?? "").split(".");
  if (
    prefix !== "16" ||
    rest.length > 0 ||
    octets.length !== 4 ||
    !octets.every((octet) => OCTET.test(octet) && Number(octet) <= 255)
  ) {
    return Result.fail(`'${text}' is not an IPv4 /16 such as 10.42.0.0/16`);
  }
  const [a = 0, b = 0, c, d] = octets.map(Number);
  if (c !== 0 || d !== 0)
    return Result.fail(`'${text}' is not a /16 network address: ${a}.${b}.0.0/16`);
  if (!isPrivate(a, b)) {
    return Result.fail(`'${text}' is not private (10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16)`);
  }
  return Result.succeed({ a, b });
};

export const format = (pool: Pool) => `${pool.a}.${pool.b}.0.0/16`;

/** The pool's two first octets, which every address in it starts with. */
export const networkOf = (pool: Pool) => `${pool.a}.${pool.b}`;

export const subnetOf = (pool: Pool, slot: number) => `${networkOf(pool)}.${slot}.0/24`;

const SUBNET = /^(?<a>\d{1,3})\.(?<b>\d{1,3})\.(?<slot>\d{1,3})\.0\/24$/u;

/**
 * The ULA group naming a pool: its two octets XOR `10.42`, so the default pool keeps its
 * `fd0a:42:0:<slot>::/64` networks and every other pool gets ones of its own.
 */
const groupOf = (a: number, b: number) =>
  (((a << 8) | b) ^ ((DEFAULT.a << 8) | DEFAULT.b)).toString(16);

/**
 * Derives the companion ULA IPv6 `/64` (`fd0a:42:<pool>:<slot>::/64`) from a project's IPv4 `/24`.
 * Project bridges are node-local; published ports use DNAT and outbound traffic masquerades.
 */
export const ipv6NetworkOf = (subnet: string) =>
  Option.map(Option.fromNullishOr(SUBNET.exec(subnet)?.groups), (groups) => {
    const prefix = `fd0a:42:${groupOf(Number(groups["a"]), Number(groups["b"]))}:${Number(groups["slot"]).toString(16)}`;
    return { subnet: `${prefix}::/64`, gateway: `${prefix}::1` };
  });

const inPool = (pool: Pool, subnet: string) => subnet.startsWith(`${networkOf(pool)}.`);

/**
 * Every network a project bridge may use: the pool's IPv4 `/16` and ULA `/48`, plus the subnets of
 * projects made under an earlier pool.
 */
export const projectNetworks = (pool: Pool, subnets: ReadonlyArray<string>) => [
  format(pool),
  `fd0a:42:${groupOf(pool.a, pool.b)}::/48`,
  ...[...new Set(subnets)]
    .filter((subnet) => !inPool(pool, subnet))
    .flatMap((subnet: string) =>
      Option.match(ipv6NetworkOf(subnet), {
        onNone: () => [subnet],
        onSome: (ipv6) => [subnet, ipv6.subnet],
      }),
    ),
];

const SubnetRow = Schema.Struct({ subnet: Schema.String });

/** Every subnet a project, live or deleted, was given: a deleted one's bridge may linger. */
export const projectSubnets = ReadSql.use((sql) =>
  sql`SELECT DISTINCT subnet FROM project ORDER BY subnet`.pipe(Rows.all(SubnetRow)),
).pipe(Effect.map(Arr.map((row) => row.subnet)));

const CANDIDATES: ReadonlyArray<Pool> = [
  ...Arr.map(Arr.range(DEFAULT.b, 255), (b) => ({ a: 10, b })),
  ...Arr.map(Arr.range(16, 31), (b) => ({ a: 172, b })),
  { a: 192, b: 168 },
];

/** The first private `/16` that shares no address with `used`. */
export const firstFree = (used: ReadonlyArray<string>) =>
  Arr.findFirst(CANDIDATES, (pool) => !Arr.some(used, (cidr) => overlaps(format(pool), cidr)));

interface Ipv4Range {
  readonly base: number;
  readonly prefix: number;
}

const rangeOf = (cidr: string): Option.Option<Ipv4Range> => {
  const [address = "", prefix = ""] = cidr.split("/");
  const octets = address.split(".").map(Number);
  const length = Number(prefix);
  if (octets.length !== 4 || !Number.isInteger(length) || length < 0 || length > 32) {
    return Option.none();
  }
  if (!octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)) {
    return Option.none();
  }
  const [a = 0, b = 0, c = 0, d = 0] = octets;
  return Option.some({ base: ((a * 256 + b) * 256 + c) * 256 + d, prefix: length });
};

const startOf = ({ base, prefix }: Ipv4Range) => base - (base % 2 ** (32 - prefix));

/** Whether two IPv4 CIDRs share an address; anything unparsable shares none. */
export const overlaps = (left: string, right: string) =>
  Option.match(Option.all([rangeOf(left), rangeOf(right)]), {
    onNone: () => false,
    onSome: ([one, other]) => {
      const prefix = Math.min(one.prefix, other.prefix);
      return startOf({ ...one, prefix }) === startOf({ ...other, prefix });
    },
  });
