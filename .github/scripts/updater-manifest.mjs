// Prints the `updater` part of a release's manifest: the oldest alloco whose updater may put it on a
// node (`oldestUpdater` in release.json, null for any), and the format of its update records.
// Every release repeats it, since a node only sees the latest manifest.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

const formatOf = (machines) =>
  machines === undefined
    ? undefined
    : JSON.parse(machines).machines.find(({ id }) => id === "Updater")?.version;

const numbers = (version) => version.replace(/^v/u, "").split(".").map(Number);
const isOlder = (left, right) => {
  const [a, b] = [numbers(left), numbers(right)];
  const at = a.findIndex((part, index) => part !== b[index]);
  return at !== -1 && a[at] < b[at];
};

/** `now` and `before`: the text of release.json and machines.json, here and in the release before. */
export const updaterOf = (now, before) => {
  const { oldestUpdater: oldest } = JSON.parse(now.release);
  const format = formatOf(now.machines);
  if (format === undefined) throw new Error("machines.json has no Updater.");
  const last = before.release === undefined ? null : JSON.parse(before.release).oldestUpdater;
  if (last !== null && (oldest === null || isOlder(oldest, last))) {
    throw new Error(
      `release.json lowers oldestUpdater from ${last}. Broken updaters would run again.`,
    );
  }
  if (oldest === null) return undefined;
  const lastFormat = formatOf(before.machines);
  if (oldest !== last && lastFormat !== format) {
    throw new Error(
      `This release replaces older updaters, and changes the update records from format ${lastFormat} to ${format}. Nodes with those updaters could not follow. Release the fix with format ${lastFormat} first.`,
    );
  }
  return { oldest, format };
};

if (import.meta.url === NodeURL.pathToFileURL(process.argv[1] ?? "").href) {
  const tag = process.env.PREVIOUS_TAG;
  // A tag that is not here would read as a release without these files.
  if (tag)
    NodeChildProcess.execFileSync("git", ["rev-parse", "--verify", "--quiet", `${tag}^{commit}`]);
  const at = (file) => {
    if (!tag) return undefined;
    try {
      return NodeChildProcess.execFileSync("git", ["show", `${tag}:${file}`], {
        stdio: ["ignore", "pipe", "ignore"],
      }).toString();
    } catch {
      return undefined;
    }
  };
  const here = (file) => NodeFS.readFileSync(file, "utf8");
  const updater = updaterOf(
    { release: here("release.json"), machines: here("machines.json") },
    { release: at("release.json"), machines: at("machines.json") },
  );
  console.log(JSON.stringify(updater ?? null));
}
