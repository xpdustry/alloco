import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

// Only narrow, well-understood changes can opt out. Unknown paths, CI changes,
// and missing history all get the same coverage as a push to master.
const full = {
  check_mode: "full",
  deep: true,
  panel_build: true,
  root: true,
  smoke: true,
  image_alloco: true,
  image_gateway: true,
  cli: true,
  docker: true,
};
export function plan(files) {
  if (!files.length) return full;
  const jobs = {
    check_mode: "format",
    deep: false,
    panel_build: false,
    root: false,
    smoke: false,
    image_alloco: false,
    image_gateway: false,
    cli: false,
    docker: false,
  };
  for (const file of files) {
    if (file.endsWith(".md")) continue;
    jobs.check_mode = "full";
    if (file.startsWith("packages/panel/")) {
      jobs.panel_build = jobs.smoke = jobs.image_alloco = true;
    } else if (file.startsWith("packages/server/src/cli/")) {
      jobs.cli = jobs.image_alloco = true;
    } else if (file === "docker/gateway.Dockerfile") {
      jobs.image_gateway = jobs.docker = true;
    } else {
      return full;
    }
  }
  return jobs;
}

export function changedFiles(base, cwd = NodeProcess.cwd()) {
  if (!base) return [];
  try {
    // PR checkouts are merge commits. Count both sides of renames, including
    // moves from shared code into a more narrowly tested directory.
    const paths = NodeChildProcess.execFileSync(
      "git",
      ["diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return paths.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

if (import.meta.url === NodeURL.pathToFileURL(NodeProcess.argv[1]).href) {
  const { PR_BASE_SHA, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = NodeProcess.env;
  const files = changedFiles(PR_BASE_SHA);
  const jobs = Object.entries(plan(files));
  const result = jobs.map(([key, value]) => key + "=" + value).join("\n") + "\n";
  if (GITHUB_OUTPUT) NodeFS.appendFileSync(GITHUB_OUTPUT, result);
  if (GITHUB_STEP_SUMMARY)
    NodeFS.appendFileSync(
      GITHUB_STEP_SUMMARY,
      "### Test plan\n\n" +
        jobs.map(([key, value]) => "- " + key + " · " + value).join("\n") +
        "\n",
    );
  NodeProcess.stdout.write(result);
}
