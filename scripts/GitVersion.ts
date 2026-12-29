/** Git and UTC commit time determine the same CalVer in every release job. */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- PrintVersion runs in CI before bun install, with no Effect/npm dependencies.
import * as NodeChildProcess from "node:child_process";

import { parseVersion } from "@alloco/server/system/ReleaseVersion.ts";

const releaseTag = (tag: string) => {
  const version = tag.slice(1);
  const parsed = parseVersion(version);
  if (!tag.startsWith("v") || parsed === undefined || parsed.dev || parsed.year === 0) {
    throw new Error(`Tag "${tag}" is not a valid vYYYY.M.BUILD release tag.`);
  }
  return { ...parsed, version };
};

/** HEAD's version: `tag` when given, HEAD's own tag, or the next build of its commit's UTC month. */
export const readGitVersion = (options: {
  readonly cwd?: string;
  readonly release: boolean;
  readonly tag?: string | undefined;
}): string => {
  if (options.tag !== undefined && options.tag !== "") return releaseTag(options.tag).version;
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.spawnSync("git", args, { cwd: options.cwd, encoding: "utf8" });
  const shown = git("show", "--no-patch", "--format=%ct", "HEAD");
  if (shown.status !== 0) {
    if (options.release) throw new Error("Cannot calculate a release without a Git commit.");
    return "0.0.0-dev";
  }
  // oxlint-disable-next-line effecttsgo/global-date -- PrintVersion runs before bun install.
  const date = new Date(Number(shown.stdout) * 1000);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  let next = `${year}.${month}.0`;
  const described = git("describe", "--tags", "--match", "v[0-9]*", "--long");
  const [, tag, distance] = /^(v.+)-(\d+)-g[0-9a-f]+$/u.exec(described.stdout.trim()) ?? [];
  if (tag !== undefined) {
    const last = releaseTag(tag);
    if (distance === "0") return last.version;
    // The build advances even if the commit clock went backwards.
    if (year * 12 + month <= last.year * 12 + last.month) {
      next = `${last.year}.${last.month}.${last.build + 1}`;
    }
  }
  return options.release ? next : `${next}-dev`;
};
