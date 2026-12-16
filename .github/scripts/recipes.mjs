import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";

import { VERSION } from "../../packages/contract/src/Version.ts";
import {
  LAB_DEFAULTS,
  labImageTag,
  PROBE_DOCKERFILE,
} from "../../packages/server/src/app/docker-labs/CheckoutImages.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const { parse: parseYaml } = NodeModule.createRequire(
  new URL("../../packages/server/package.json", import.meta.url),
)("yaml");

export const RECIPE_SUFFIX = ".recipes.test.ts";
export const recipeShards = ["1/3", "2/3", "3/3"];

const WEIGHTS = {
  Satisfactory: 170,
  ShippedRecipes: 75,
  Catalogue: 70,
};
const UNLISTED_WEIGHT = 60;

const nameOf = (file) => file.split("/").at(-1)?.replace(RECIPE_SUFFIX, "") ?? "";
const weightOf = (file) => WEIGHTS[nameOf(file)] ?? UNLISTED_WEIGHT;

export function recipeFiles() {
  return NodeChildProcess.execFileSync("git", ["ls-files", "-z", "packages/server/src"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file.endsWith(RECIPE_SUFFIX))
    .sort((a, b) => a.localeCompare(b));
}

// LPT bin packing across shards so heavy recipe files (Satisfactory) get a runner of their own
// and any newly added `*.recipes.test.ts` file is always picked up automatically.
export function planRecipeShards(files = recipeFiles()) {
  const bins = Array.from({ length: Math.min(recipeShards.length, files.length) }, () => ({
    files: [],
    weight: 0,
  }));
  const longestFirst = [...files].sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b));
  for (const file of longestFirst) {
    const lightest = bins.reduce((best, bin) => (bin.weight < best.weight ? bin : best));
    lightest.files.push(file);
    lightest.weight += weightOf(file);
  }
  return bins.filter((bin) => bin.files.length > 0).map((bin) => bin.files);
}

export function filesForShard(shard, shards = planRecipeShards()) {
  const index = recipeShards.indexOf(shard);
  const files = index === -1 ? undefined : shards[index];
  if (
    !Array.isArray(files) ||
    !files.length ||
    files.some((file) => typeof file !== "string" || !/^[\w][\w./-]*$/u.test(file))
  ) {
    throw new Error("Missing or invalid recipe shard");
  }
  return files;
}

export function shippedRecipeImages() {
  const images = new Map();
  for (const file of NodeFS.globSync("recipes/*.yaml").sort((a, b) => a.localeCompare(b))) {
    const parsed = parseYaml(NodeFS.readFileSync(file, "utf8"));
    if (parsed?.slug && parsed?.runtime?.image) {
      images.set(parsed.slug, parsed.runtime.image);
    }
  }
  return images;
}

export function recipeImagesFor(files, bySlug = shippedRecipeImages()) {
  const images = new Set([LAB_DEFAULTS.caddy]);
  for (const file of files) {
    const source = NodeFS.readFileSync(file, "utf8");
    for (const [slug, image] of bySlug) {
      if (source.includes(`"${slug}"`) || source.includes(`'${slug}'`)) {
        images.add(image);
      }
    }
  }
  return [...images].sort((a, b) => a.localeCompare(b));
}

// Build the probe tag once before concurrent tests can race to replace it on the same engine.
async function buildProbe() {
  const tag = labImageTag("alloco-lab/probe", PROBE_DOCKERFILE);
  const result = exec("docker", ["build", "--quiet", "--tag", tag, "-"]);
  result.child.stdin.end(PROBE_DOCKERFILE);
  await result;
}

async function prepare(shard) {
  const files = filesForShard(shard);
  const images = recipeImagesFor(files);
  const output = (line) => NodeFS.appendFileSync(NodeProcess.env.GITHUB_OUTPUT, line + "\n");
  output(`version=${VERSION}`);

  await Promise.all([
    buildProbe(),
    ...images.map((image) => exec("docker", ["pull", "--quiet", image])),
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
  // Host runs bind host ports and manage /srv/alloco-lab directly as root.
  if (NodeProcess.env.RUNNER_ENVIRONMENT !== "github-hosted")
    throw new Error("Expected a hosted runner");
  const envArgs = [
    "PATH=" + NodeProcess.env.PATH,
    "ALLOCO_LAB_WORKER_IMAGE=alloco-lab/alloco:checkout",
  ];
  const dockerConfig =
    NodeProcess.env.DOCKER_CONFIG ||
    (NodeProcess.env.HOME &&
    NodeFS.existsSync(NodePath.join(NodeProcess.env.HOME, ".docker", "config.json"))
      ? NodePath.join(NodeProcess.env.HOME, ".docker")
      : undefined);
  if (dockerConfig) envArgs.push("DOCKER_CONFIG=" + dockerConfig);
  NodeChildProcess.execFileSync(
    "sudo",
    ["env", ...envArgs, "pnpm", "test:recipes", "--host", "--", ...files],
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
