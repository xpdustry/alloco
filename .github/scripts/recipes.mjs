import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";

import { VERSION } from "../../packages/contract/src/Version.ts";
import {
  LAB_DEFAULTS,
  labImageTag,
  PROBE_DOCKERFILE,
} from "../../packages/server/src/app/docker-labs/CheckoutImages.ts";
import { pack } from "../../packages/server/src/app/docker-labs/DindPlan.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

export const RECIPE_SUFFIX = ".recipes.test.ts";
export const recipeShards = ["1/3", "2/3", "3/3"];

// Approximate seconds per file, so Satisfactory and Palworld keep a runner each.
const WEIGHTS = { Satisfactory: 170, Palworld: 300, ShippedRecipes: 75, Catalogue: 70 };
const weightOf = (file) => WEIGHTS[NodePath.basename(file, RECIPE_SUFFIX)] ?? 60;

export function recipeFiles() {
  return NodeChildProcess.execFileSync("git", ["ls-files", "-z", "packages/server/src"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file.endsWith(RECIPE_SUFFIX));
}

// Every tracked recipe file lands in exactly one shard, a new one included.
export function planRecipeShards(files = recipeFiles()) {
  return pack(files, recipeShards.length, weightOf).map((bin) => bin.files);
}

export function filesForShard(shard, shards = planRecipeShards()) {
  const files = shards[recipeShards.indexOf(shard)];
  if (
    !Array.isArray(files) ||
    !files.length ||
    files.some((file) => typeof file !== "string" || !/^[\w][\w./-]*$/u.test(file))
  ) {
    throw new Error("Missing or invalid recipe shard");
  }
  return files;
}

// Build the probe tag once before concurrent tests can race to replace it on the same engine.
async function buildProbe() {
  const result = exec("docker", [
    "build",
    "--quiet",
    "--tag",
    labImageTag("alloco-lab/probe", PROBE_DOCKERFILE),
    "-",
  ]);
  result.child.stdin.end(PROBE_DOCKERFILE);
  await result;
}

async function prepare(shard) {
  filesForShard(shard);
  const output = (line) => NodeFS.appendFileSync(NodeProcess.env.GITHUB_OUTPUT, line + "\n");
  output(`version=${VERSION}`);

  await Promise.all([
    buildProbe(),
    exec("docker", ["pull", "--quiet", LAB_DEFAULTS.caddy]),
    exec("pnpm", ["build:server"]),
    exec("pnpm", ["build:panel"]),
  ]);

  // Override the two build stages with the same bundles built from the runner's locked install.
  const context = NodeFS.mkdtempSync(NodePath.join(NodeProcess.env.RUNNER_TEMP, "bundles-"));
  for (const name of ["server", "panel"]) {
    const dir = "packages/" + name + "/dist";
    NodeFS.cpSync(dir, NodePath.join(context, "app", dir), { recursive: true });
  }
  output(`contexts<<EOF\nserver=${context}\npanel=${context}\nEOF`);
}

function run(shard) {
  const files = filesForShard(shard);
  // Labs bind host ports and manage /srv/alloco-lab as root: only on a disposable VM.
  if (NodeProcess.env.RUNNER_ENVIRONMENT !== "github-hosted")
    throw new Error("Expected a hosted runner");
  // Root pulls with the Docker Hub login the runner's user holds.
  const dockerConfig =
    NodeProcess.env.DOCKER_CONFIG || NodePath.join(NodeProcess.env.HOME ?? "", ".docker");
  NodeChildProcess.execFileSync(
    "sudo",
    [
      "env",
      "PATH=" + NodeProcess.env.PATH,
      "DOCKER_CONFIG=" + dockerConfig,
      "ALLOCO_LAB_WORKER_IMAGE=alloco-lab/alloco:checkout",
      "pnpm",
      "test:recipes",
      "--host",
      "--",
      ...files,
    ],
    { stdio: "inherit" },
  );
}

if (import.meta.main) {
  const [command, shard] = NodeProcess.argv.slice(2);
  if (command === "prepare") {
    await prepare(shard);
  } else if (command === "run") {
    run(shard);
  } else {
    throw new Error("Invalid recipe command");
  }
}
