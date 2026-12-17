/** Git and UTC commit time determine the same CalVer in every release job. */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- PrintVersion runs in CI before pnpm install, with no Effect/npm dependencies.
import * as NodeChildProcess from "node:child_process";

const CALVER = /^([1-9]\d{3})\.([1-9]|1[0-2])\.(0|[1-9]\d*)(-dev)?$/u;
const DESCRIBE_LINE = /^(v.+)-(\d+)-g[0-9a-f]+$/u;

/** Local checkouts and Docker labs use 0.0.0 until a build stamps the version. */
export const parseVersion = (value: string) => {
  if (value === "0.0.0" || value === "0.0.0-dev") {
    return { year: 0, month: 0, build: 0, dev: value.endsWith("-dev") };
  }
  const match = CALVER.exec(value);
  if (match === null) return undefined;
  const build = Number(match[3]);
  if (!Number.isSafeInteger(build)) return undefined;
  return { year: Number(match[1]), month: Number(match[2]), build, dev: match[4] !== undefined };
};

const releaseTag = (tag: string) => {
  const version = tag.slice(1);
  const parsed = parseVersion(version);
  if (!tag.startsWith("v") || parsed === undefined || parsed.dev || parsed.year === 0) {
    throw new Error(`Tag "${tag}" is not a valid vYYYY.M.BUILD release tag.`);
  }
  return { ...parsed, version };
};

export interface NearestTag {
  readonly tag: string;
  readonly distance: number;
}

export interface VersionInput {
  /** Unix timestamp in seconds (typically `git show --no-patch --format=%ct HEAD`). */
  readonly committedAtSeconds: number;
  /** Nearest reachable `v*` tag and commit distance from HEAD, or `null` if untagged. */
  readonly nearestTag: NearestTag | null;
  /** Explicit tag (`vYYYY.M.BUILD`) from a tag push or manual workflow input. */
  readonly explicitTag?: string | undefined;
  /** When `false` (non-release CI builds), appends `-dev` unless HEAD is directly tagged. */
  readonly release: boolean;
}

/** Parses `git describe --tags --match 'v[0-9]*' --long` output. */
export const parseGitDescribe = (output: string): NearestTag | undefined => {
  const match = DESCRIBE_LINE.exec(output.trim());
  if (match === null) return undefined;
  return { tag: match[1] ?? "", distance: Number(match[2]) };
};

/** Keep a tagged commit exact. Advance the build even if the commit clock went backwards. */
export const computeReleaseVersion = (input: VersionInput): string => {
  if (input.explicitTag !== undefined && input.explicitTag !== "")
    return releaseTag(input.explicitTag).version;

  // oxlint-disable-next-line effecttsgo/global-date -- PrintVersion runs before pnpm install.
  const date = new Date(input.committedAtSeconds * 1000);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  let next = `${year}.${month}.0`;
  if (input.nearestTag !== null) {
    const last = releaseTag(input.nearestTag.tag);
    if (input.nearestTag.distance === 0) return last.version;
    if (year * 12 + month <= last.year * 12 + last.month) {
      next = `${last.year}.${last.month}.${last.build + 1}`;
    }
  }
  if (parseVersion(next) === undefined)
    throw new Error(`Cannot generate a release version: ${next}`);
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
    if (shown.status !== 0) {
      if (options.release) throw new Error("Cannot calculate a release without a Git commit.");
      return "0.0.0-dev";
    }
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
