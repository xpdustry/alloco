import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";

const lines = (text: string) => Arr.filter(Str.split(text, "\n"), Str.isNonEmpty);

const TCP_LISTEN = "0A";

const localPorts = (text: string, keep: (state: string) => boolean): ReadonlySet<number> =>
  new Set(
    Arr.flatMap(Arr.drop(lines(text), 1), (line) => {
      const [, local, , state] = Arr.filter(Str.split(Str.trim(line), " "), Str.isNonEmpty);
      const port = local === undefined ? undefined : Arr.last(Str.split(local, ":"));
      return state !== undefined && keep(state) && port !== undefined && Option.isSome(port)
        ? [Number.parseInt(port.value, 16)]
        : [];
    }).filter((port) => port > 0),
  );

export const listeningPorts = (text: string): ReadonlySet<number> =>
  localPorts(text, (state) => state === TCP_LISTEN);

export const boundUdpPorts = (text: string): ReadonlySet<number> => localPorts(text, () => true);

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
