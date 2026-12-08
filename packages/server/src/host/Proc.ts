import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";

const lines = (text: string) => Arr.filter(Str.split(text, "\n"), Str.isNonEmpty);

const TCP_LISTEN = "0A";

const portOf = (address: string | undefined) =>
  address === undefined ? Option.none() : Arr.last(Str.split(address, ":"));

const localPorts = (
  text: string,
  keep: (state: string, remotePort: string) => boolean,
): ReadonlySet<number> =>
  new Set(
    Arr.flatMap(Arr.drop(lines(text), 1), (line) => {
      const [, local, remote, state] = Arr.filter(Str.split(Str.trim(line), " "), Str.isNonEmpty);
      const port = portOf(local);
      const remotePort = Option.getOrElse(portOf(remote), () => "");
      return state !== undefined && keep(state, remotePort) && Option.isSome(port)
        ? [Number.parseInt(port.value, 16)]
        : [];
    }).filter((port) => port > 0),
  );

export const listeningPorts = (text: string): ReadonlySet<number> =>
  localPorts(text, (state) => state === TCP_LISTEN);

/**
 * Ports of unconnected UDP sockets in `/proc/net/udp{,6}`. A connected socket (a remote port other
 * than 0) is an outbound flow, such as a DNS lookup, holding an ephemeral port for moments.
 */
export const boundUdpPorts = (text: string): ReadonlySet<number> =>
  localPorts(text, (_state, remotePort) => remotePort === "0000");

const fieldsOf = (line: string) => Arr.filter(Str.split(Str.trim(line), " "), Str.isNonEmpty);

const ZERO_ADDRESS = "0".repeat(32);
// IFA_F_DADFAILED | IFA_F_TENTATIVE
const UNUSABLE_ADDRESS = 0x08 | 0x40;
// RTF_REJECT
const REJECT_ROUTE = 0x200;

const ipv6Text = (hex: string) =>
  Str.slice(1, -1)(new URL(`http://[${Arr.join(hex.match(/.{4}/gu) ?? [], ":")}]`).hostname);

/** Parses global unicast addresses from `/proc/net/if_inet6`, excluding ULA `fc00::/7` and tentative/failed addresses. */
export const globalIpv6Addresses = (text: string): ReadonlyArray<string> =>
  Arr.filterMap(lines(text), (line) => {
    const [hex, , , scope, flags] = fieldsOf(line);
    return hex === undefined ||
      !/^[0-9a-f]{32}$/u.test(hex) ||
      scope !== "00" ||
      (Number.parseInt(flags ?? "0", 16) & UNUSABLE_ADDRESS) !== 0 ||
      (Number.parseInt(Str.slice(0, 2)(hex), 16) & 0xfe) === 0xfc
      ? Result.failVoid
      : Result.succeed(ipv6Text(hex));
  });

/** Checks `/proc/net/ipv6_route` for a non-loopback, non-reject `::/0` route. */
export const hasIpv6DefaultRoute = (text: string): boolean =>
  Arr.some(lines(text), (line) => {
    const [dest, prefix, , , , , , , flags, device] = fieldsOf(line);
    return (
      dest === ZERO_ADDRESS &&
      prefix === "00" &&
      device !== undefined &&
      device !== "lo" &&
      (Number.parseInt(flags ?? "0", 16) & REJECT_ROUTE) === 0
    );
  });

export interface Route {
  readonly device: string;
  /** `address/prefix`. */
  readonly destination: string;
}

const RTF_UP = 0x1;

/** `/proc/net/route` prints addresses and masks as little-endian hex words. */
const ipv4OfHex = (hex: string) => {
  const word = Number.parseInt(hex, 16);
  return [0, 8, 16, 24].map((shift) => (word >>> shift) & 0xff);
};

const prefixOf = (mask: ReadonlyArray<number>) =>
  mask.reduce((bits, octet) => bits + octet.toString(2).replaceAll("0", "").length, 0);

/** Parses `/proc/net/route` into the IPv4 routes that are up. */
export const ipv4Routes = (text: string): ReadonlyArray<Route> =>
  Arr.filterMap(Arr.drop(lines(text), 1), (line) => {
    const [device, destination, , flags, , , , mask] = Str.trim(line).split(/\s+/u);
    if (device === undefined || destination === undefined || mask === undefined) {
      return Result.failVoid;
    }
    if (!/^[0-9A-Fa-f]{8}$/u.test(destination) || !/^[0-9A-Fa-f]{8}$/u.test(mask)) {
      return Result.failVoid;
    }
    if ((Number.parseInt(flags ?? "0", 16) & RTF_UP) === 0) return Result.failVoid;
    const address = Arr.join(Arr.map(ipv4OfHex(destination), String), ".");
    return Result.succeed({ device, destination: `${address}/${prefixOf(ipv4OfHex(mask))}` });
  });

/**
 * Parses `/proc/net/ipv6_route` into the IPv6 routes that are up. It has no header; each line is
 * the destination as 32 hex digits, its prefix length in hex, then source, next hop, metric,
 * counters, flags and the device.
 */
export const ipv6Routes = (text: string): ReadonlyArray<Route> =>
  Arr.filterMap(lines(text), (line) => {
    const [destination, prefix, , , , , , , flags, device] = Str.trim(line).split(/\s+/u);
    if (destination === undefined || prefix === undefined || device === undefined) {
      return Result.failVoid;
    }
    if (!/^[0-9A-Fa-f]{32}$/u.test(destination) || !/^[0-9A-Fa-f]{2}$/u.test(prefix)) {
      return Result.failVoid;
    }
    if ((Number.parseInt(flags ?? "0", 16) & RTF_UP) === 0) return Result.failVoid;
    const address = Arr.join(destination.toLowerCase().match(/.{4}/gu) ?? [], ":");
    return Result.succeed({ device, destination: `${address}/${Number.parseInt(prefix, 16)}` });
  });

export const kernelAtLeast = (release: string, major: number, minor: number): boolean => {
  const match = /^(?<major>\d+)\.(?<minor>\d+)/u.exec(Str.trim(release))?.groups;
  if (match === undefined) return false;
  const found = [Number(match["major"]), Number(match["minor"])] as const;
  return found[0] > major || (found[0] === major && found[1] >= minor);
};

export interface MountEntry {
  readonly mountPoint: string;
  readonly fsType: string;
  /** Combined per-mount and superblock options (quota flags appear in superblock options). */
  readonly options: ReadonlyArray<string>;
}

// `/proc/self/mountinfo` escapes whitespace and backslashes as `\ooo` octal.
const unescape = (field: string) =>
  Arr.join(
    Arr.map(Str.split(field, /\\(?=[0-7]{3})/u), (part, index) =>
      index === 0
        ? part
        : `${String.fromCodePoint(Number.parseInt(Str.slice(0, 3)(part), 8))}${Str.slice(3)(part)}`,
    ),
    "",
  );

/** Parses `/proc/self/mountinfo` (`id parent dev root mountpoint opts [tags…] - fstype source superopts`). */
export const mountInfo = (text: string): ReadonlyArray<MountEntry> =>
  Arr.flatMap(lines(text), (line) => {
    const [left, right] = Str.split(line, " - ");
    const fields = Str.split(left ?? "", " ");
    const [fsType, , superOptions] = Str.split(right ?? "", " ");
    const mountPoint = fields[4];
    const options = fields[5];
    return mountPoint === undefined || fsType === undefined
      ? []
      : [
          {
            mountPoint: unescape(mountPoint),
            fsType,
            options: [...Str.split(options ?? "", ","), ...Str.split(superOptions ?? "", ",")],
          },
        ];
  });

const isUnder = (path: string, mountPoint: string) =>
  mountPoint === "/" || path === mountPoint || Str.startsWith(`${mountPoint}/`)(path);

export const mountOf = (
  entries: ReadonlyArray<MountEntry>,
  path: string,
): MountEntry | undefined => {
  let best: MountEntry | undefined;
  for (const entry of entries) {
    if (
      isUnder(path, entry.mountPoint) &&
      entry.mountPoint.length >= (best?.mountPoint.length ?? 0)
    ) {
      best = entry;
    }
  }
  return best;
};

const PROJECT_QUOTA_OPTIONS = new Set(["prjquota", "prjjquota", "pquota"]);

/** True for ext4 (`prjquota`/`prjjquota`) or XFS (`pquota`/`prjquota`) mounts. */
export const hasProjectQuota = (entry: MountEntry): boolean =>
  (entry.fsType === "ext4" || entry.fsType === "xfs") &&
  Arr.some(entry.options, (option) => PROJECT_QUOTA_OPTIONS.has(option));

export interface SubordinateRange {
  readonly name: string;
  readonly start: number;
  readonly count: number;
}

export const subordinateRanges = (text: string): ReadonlyArray<SubordinateRange> =>
  Arr.filterMap(lines(text), (line) => {
    const [name, start, count, ...rest] = Str.split(Str.trim(line), ":");
    const from = Number(start);
    const size = Number(count);
    return name === undefined ||
      name === "" ||
      rest.length > 0 ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(size) ||
      size <= 0
      ? Result.failVoid
      : Result.succeed({ name, start: from, count: size });
  });
