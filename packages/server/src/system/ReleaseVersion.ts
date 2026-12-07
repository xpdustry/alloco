/**
 * Computes release versions from git history using HEAD's fixed commit timestamp (UTC) so every
 * job in a CI or release run calculates the exact same version, even across month rollovers.
 *
 * Supports both automatic CalVer (`YYYY.M.BUILD`, matching `xpdustry/distributor`) and explicit
 * SemVer tags (`v0.1.0`, `v1.2.3-rc.1`, `v2026.12.0`). `YYYY.M.BUILD` without zero-padding is
 * valid SemVer too, so npm/pnpm, `Releases.compareVersions`, and OCI labels handle both uniformly.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- PrintVersion runs in CI before pnpm install, with no Effect/npm dependencies.
import * as NodeChildProcess from "node:child_process";

/** UTC (year, month 1..12) from Unix epoch seconds (Howard Hinnant's civil_from_days). */
const utcYearMonth = (unixSeconds: number): { readonly year: number; readonly month: number } => {
  const z = Math.floor(unixSeconds / 86_400) + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = y + (month <= 2 ? 1 : 0);
  return { year, month };
};

/** Strict SemVer 2.0 core + optional prerelease (no leading zeros on numeric core segments). */
const SEMVER_CORE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const DESCRIBE_LINE = /^(v.+)-(\d+)-g[0-9a-f]+$/u;

export interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: string | undefined;
  readonly raw: string;
}

export interface NearestTag {
  readonly tag: string;
  readonly distance: number;
}

export interface VersionInput {
  /** Unix timestamp in seconds (typically `git show --no-patch --format=%ct HEAD`). */
  readonly committedAtSeconds: number;
  /** Nearest reachable `v*` tag and commit distance from HEAD, or `null` if untagged. */
  readonly nearestTag: NearestTag | null;
  /** Explicit tag (`vX.Y.Z` or `vX.Y.Z-pre`) from a tag push or manual workflow input. */
  readonly explicitTag?: string | undefined;
  /** When `false` (non-release CI builds), appends `-dev` unless HEAD is directly tagged. */
  readonly release: boolean;
}

/** Parses a strict SemVer / unpadded CalVer version string, or returns `undefined` if invalid. */
export const parseVersion = (value: string): ParsedVersion | undefined => {
  const match = SEMVER_CORE.exec(value);
  if (match === null) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4],
    raw: value,
  };
};

/** Parses a `v`-prefixed version tag (e.g. `v0.1.0`, `v2026.12.0`, `v1.0.0-rc.1`). */
export const parseVersionTag = (tag: string): ParsedVersion | undefined =>
  tag.startsWith("v") ? parseVersion(tag.slice(1)) : undefined;

/** Parses `git describe --tags --match 'v[0-9]*' --long` output. */
export const parseGitDescribe = (output: string): NearestTag | undefined => {
  const match = DESCRIBE_LINE.exec(output.trim());
  if (match === null) return undefined;
  return { tag: match[1] ?? "", distance: Number(match[2]) };
};

/**
 * Computes the version for a build or release from a fixed commit timestamp and nearest tag:
 * - An explicit tag (`vX.Y.Z` or `vX.Y.Z-pre`) is validated and used verbatim (SemVer or CalVer).
 * - Otherwise, calculates `YYYY.M.BUILD` in UTC from `committedAtSeconds`:
 *   - On a tagged commit (`distance === 0`), returns that tag's version verbatim.
 *   - With no prior tag, returns `${year}.${month}.0`.
 *   - If `committedAtSeconds` is in the same or earlier month than the nearest tag, bumps the
 *     micro build (`${tagYear}.${tagMonth}.${tagBuild + 1}`), or graduates a prerelease tag of
 *     that month to `${tagYear}.${tagMonth}.${tagBuild}`.
 *   - Otherwise (a newer month, or moving from an earlier SemVer tag like `v0.1.0`), starts
 *     `${year}.${month}.0`.
 * - Non-release builds (`release: false`) append `-dev` unless HEAD is directly tagged.
 */
export const computeReleaseVersion = (input: VersionInput): string => {
  if (input.explicitTag !== undefined && input.explicitTag !== "") {
    const parsed = parseVersionTag(input.explicitTag);
    if (parsed === undefined) {
      throw new Error(
        `Tag "${input.explicitTag}" is not a valid vMAJOR.MINOR.PATCH[-prerelease] SemVer/CalVer tag (no leading zeros).`,
      );
    }
    return parsed.raw;
  }

  const { year, month } = utcYearMonth(input.committedAtSeconds);

  let next: string;
  if (input.nearestTag === null) {
    next = `${year}.${month}.0`;
  } else {
    const parsed = parseVersionTag(input.nearestTag.tag);
    if (parsed === undefined) {
      throw new Error(
        `Nearest tag "${input.nearestTag.tag}" is not a valid vMAJOR.MINOR.PATCH[-prerelease] tag.`,
      );
    }
    if (input.nearestTag.distance === 0) {
      return parsed.raw;
    }
    const sameOrEarlierMonth = year * 12 + month <= parsed.major * 12 + parsed.minor;
    if (sameOrEarlierMonth) {
      const nextPatch = parsed.prerelease !== undefined ? parsed.patch : parsed.patch + 1;
      next = `${parsed.major}.${parsed.minor}.${nextPatch}`;
    } else {
      next = `${year}.${month}.0`;
    }
  }

  return input.release ? next : `${next}-dev`;
};

const runGit = (args: ReadonlyArray<string>, cwd?: string) =>
  NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });

/** Reads HEAD's commit timestamp and nearest `v*` tag from git and computes the version. */
export const readGitVersion = (options: {
  readonly cwd?: string | undefined;
  readonly release: boolean;
  readonly explicitTag?: string | undefined;
  readonly timestampSeconds?: number | undefined;
}): string => {
  if (options.explicitTag !== undefined && options.explicitTag !== "") {
    return computeReleaseVersion({
      committedAtSeconds: options.timestampSeconds ?? 0,
      nearestTag: null,
      explicitTag: options.explicitTag,
      release: options.release,
    });
  }

  let committedAtSeconds = options.timestampSeconds;
  if (committedAtSeconds === undefined) {
    const shown = runGit(["show", "--no-patch", "--format=%ct", "HEAD"], options.cwd);
    if (shown.status !== 0) return options.release ? "0.0.0" : "0.0.0-dev";
    committedAtSeconds = Number(shown.stdout.trim());
    if (!Number.isFinite(committedAtSeconds)) {
      throw new Error(`Could not parse git HEAD timestamp: "${shown.stdout.trim()}"`);
    }
  }

  const described = runGit(["describe", "--tags", "--match", "v[0-9]*", "--long"], options.cwd);
  const nearestTag = described.status === 0 ? (parseGitDescribe(described.stdout) ?? null) : null;

  return computeReleaseVersion({
    committedAtSeconds,
    nearestTag,
    release: options.release,
  });
};
