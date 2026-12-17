import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeTest from "node:test";

import {
  canShareEngine,
  requiresGateway,
} from "../../packages/server/src/app/docker-labs/DindPlan.ts";
import { incremental, matrices, plan } from "./plan-ci.mjs";
import { planRecipeShards, RECIPE_SUFFIX, recipeShards } from "./recipes.mjs";
import { dindShards, labArgs, labShards } from "./run-selected.mjs";

const { parse } = NodeModule.createRequire(
  new URL("../../packages/server/package.json", import.meta.url),
)("yaml");
const workflow = (name) =>
  parse(NodeFS.readFileSync(new URL("../workflows/" + name + ".yaml", import.meta.url), "utf8"));
await NodeTest.test("publishing waits for each suite and uses the exact verified commit", () => {
  const { jobs } = workflow("release");
  const ref = "${{ needs.prepare.outputs.sha }}";
  NodeAssert.deepEqual(jobs.release.needs.toSorted(), ["cli", "prepare", "recipes", "verify"]);
  for (const suite of ["verify", "recipes", "cli"]) {
    NodeAssert.equal(jobs[suite].with.ref, ref);
  }
  NodeAssert.equal(jobs.verify.with.mode, "release");
  NodeAssert.equal(jobs.cli.with.upload, true);
  NodeAssert.equal(jobs.release.steps[0].with.ref, ref);
  NodeAssert.deepEqual(
    workflow("cli")
      .jobs.build.strategy.matrix.include.map((row) => row.target)
      .toSorted(),
    ["linux-arm64", "linux-x64"],
  );
});

await NodeTest.test(
  "release checks its own manifest with the installer and does not ship it",
  () => {
    const commands = workflow("release")
      .jobs.release.steps.map((step) => step.run)
      .join("\n");
    NodeAssert.match(
      commands,
      /bash install\/install\.sh --server --manifest manifest\.json .*--dry-run/u,
    );
    const create = commands.slice(commands.indexOf("gh release create"));
    NodeAssert.match(create, /manifest\.json/u);
    NodeAssert.doesNotMatch(create, /install\.sh/u);
    NodeAssert.match(commands, /--generate-notes/u);
    NodeAssert.match(commands, /--notes-start-tag "\$PREVIOUS_TAG"/u);
  },
);

await NodeTest.test("triage only blocks merges included since the previous release", () => {
  const { prepare } = workflow("release").jobs;
  const triage = prepare.steps.find((step) => step.id === "triage").run;
  // The target tag already exists. The branch has advanced since it was cut.
  // Ignore the developer's git config, such as tag.gpgsign, which makes `git tag` sign.
  const result = NodeChildProcess.spawnSync("bash", ["-eo", "pipefail"], {
    encoding: "utf8",
    env: { ...NodeProcess.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    input: `
    repo=$(mktemp -d)
    trap 'cat "$repo/outputs"; rm -rf "$repo"' EXIT
    cd "$repo"
    git init -q
    git config user.name test
    git config user.email test@example.org
    for tag in v1 v2 v3; do
      git commit -qm "$tag" --allow-empty
      git tag "$tag"
    done
    git checkout -q --detach v2
    GITHUB_OUTPUT=outputs
    gh() {
      if [[ $2 == graphql ]]; then
        for n in 1 2 3; do echo "$(git rev-parse v$n) $n"; done
      else
        printf 'v3\\nv1\\n'
      fi
    }
    ${triage}
    `,
  });
  NodeAssert.equal(result.status, 1, result.stderr);
  NodeAssert.match(result.stdout, /previous=v1/u);
  NodeAssert.deepEqual(result.stdout.match(/#\d+/gu), ["#2"]);
});

await NodeTest.test("CLI builds pass only on success or a planned skip", () => {
  const job = workflow("ci").jobs["cli-result"];
  NodeAssert.deepEqual(job.needs, ["plan", "cli"]);
  NodeAssert.match(job.if, /always\(\)/u);
  for (const planned of ["true", "false", ""]) {
    for (const result of ["success", "failure", "cancelled", "skipped"]) {
      const expected =
        (planned === "true" && result === "success") ||
        (planned === "false" && result === "skipped");
      const run = NodeChildProcess.spawnSync("bash", ["-ec", job.steps[0].run], {
        env: { ...NodeProcess.env, PLANNED: planned, RESULT: result },
      });
      NodeAssert.equal(run.status, expected ? 0 : 1, planned + ":" + result);
    }
  }
});

await NodeTest.test("Check blocks failures and unexpected skips including a failed plan", () => {
  const { jobs } = workflow("ci");
  const check = jobs.check;
  NodeAssert.match(check.if, /always\(\)/u);
  const gates = { unit: "unit", deep: "deep", root: "root", browser: "smoke", labs: "docker" };
  const plan = { check_mode: "full", image_alloco: "true", image_gateway: "false" };
  const needs = Object.fromEntries(check.needs.map((name) => [name, { result: "success" }]));
  needs.plan.outputs = plan;
  for (const key of Object.values(gates)) plan[key] = "true";
  const passes = () =>
    NodeChildProcess.spawnSync("bash", ["-ec", check.steps[0].run], {
      env: { ...NodeProcess.env, RESULTS: JSON.stringify(needs) },
    }).status === 0;
  NodeAssert.ok(passes());
  for (const name of check.needs) {
    for (const bad of ["failure", "skipped", "cancelled"]) {
      needs[name].result = bad;
      NodeAssert.ok(!passes(), name + " " + bad);
    }
    needs[name].result = "success";
  }
  for (const [name, key] of Object.entries(gates)) {
    plan[key] = "false";
    needs[name].result = "skipped";
    NodeAssert.ok(passes());
    delete plan[key];
    NodeAssert.ok(!passes());
    plan[key] = "true";
    needs[name].result = "success";
  }
  for (const name of ["check_mode", "image_alloco", "image_gateway"]) {
    const saved = plan[name];
    delete plan[name];
    NodeAssert.ok(!passes());
    plan[name] = saved;
  }
});

await NodeTest.test("only complete suites report the merge-tree checkpoint", () => {
  const { jobs } = workflow("ci");
  for (const key of ["unit", "deep", "labs", "browser"]) {
    const job = jobs[key];
    const marker = job.steps.find(
      (step) => step.name === "Full suite at ${{ needs.plan.outputs.checkpoint }}",
    );
    NodeAssert.match(marker.run, key === "labs" ? /run-selected.mjs docker/u : /^pnpm test/u);
    if (key !== "deep") {
      const field = (key === "labs" ? "lab" : key) + "_shards";
      NodeAssert.equal(
        job.strategy.matrix.shard,
        "${{ fromJSON(needs.plan.outputs." + field + ") }}",
      );
      NodeAssert.equal(jobs.plan.outputs[field], "${{ steps.plan.outputs." + field + " }}");
      NodeAssert.ok(marker.run.includes("${{ matrix.shard }}"));
      NodeAssert.ok(job.name.endsWith("(${{ matrix.shard }})"));
    }
    if (key === "unit" || key === "labs") {
      const field = key === "unit" ? "tests" : "labs";
      NodeAssert.equal(marker.if, "matrix.shard != 'selected'");
      const selected = job.steps.find((step) => step.env?.FILTERS && step.if);
      NodeAssert.equal(selected.if, "matrix.shard == 'selected'");
      NodeAssert.equal(selected.env.FILTERS, "${{ needs.plan.outputs." + field + " }}");
      NodeAssert.equal(
        selected.run,
        "node .github/scripts/run-selected.mjs " + (key === "unit" ? "unit" : "docker"),
      );
    }
    NodeAssert.ok(jobs.check.needs.includes(key));
  }
  NodeAssert.deepEqual(jobs.docker.needs, ["plan", "labs"]);
  NodeAssert.deepEqual(jobs.smoke.needs, ["plan", "browser"]);
  NodeAssert.deepEqual(matrices(plan([])), {
    unit_shards: ["1/3", "2/3", "3/3"],
    browser_shards: ["1/2", "2/2"],
    lab_shards: ["1/5", "2/5", "3/5", "4/5", "5/5"],
  });
  const selected = matrices(
    plan([
      "packages/server/src/cli/api/Exit.test.ts",
      "packages/server/src/app/docker-labs/VolumeTrees.ts",
    ]),
  );
  NodeAssert.deepEqual(selected.unit_shards, ["selected"]);
  NodeAssert.deepEqual(selected.lab_shards, ["selected"]);
  NodeAssert.equal(workflow("release").jobs.verify.permissions.actions, "read");
});

await NodeTest.test("the names GitHub reports unlock reuse only with every shard", () => {
  const { jobs } = workflow("ci");
  const full = plan([]);
  const docs = plan(["README.md"]);
  const { unit_shards, browser_shards, lab_shards } = matrices(full);
  const names = (job, shards) =>
    shards.map((shard) => job.name.replace("${{ matrix.shard }}", shard));
  const passed = new Set([
    ...names(jobs.unit, unit_shards),
    jobs.deep.name,
    ...names(jobs.browser, browser_shards),
    ...names(jobs.labs, lab_shards),
  ]);
  NodeAssert.deepEqual(incremental(full, docs, passed, true), docs);
  const result = incremental(full, docs, passed);
  NodeAssert.deepEqual(result, { ...full, tests: [], deep: false, smoke: false, labs: [] });
  for (const name of passed) {
    const partial = new Set(passed);
    partial.delete(name);
    NodeAssert.equal(incremental(full, docs, partial, true).check_mode, "full");
    NodeAssert.notDeepEqual(incremental(full, docs, partial), result);
  }
});

await NodeTest.test("invalid shard names and filters fail before starting a test runner", () => {
  for (const [args, filters] of [
    [["docker", "3/2"], ["should-not-run"]],
    [["unit"], ["--passWithNoTests"]],
    [["unit"], []],
    [["unknown"], ["test.ts"]],
  ]) {
    const attempt = NodeChildProcess.spawnSync(
      NodeProcess.execPath,
      [".github/scripts/run-selected.mjs", ...args],
      {
        env: { ...NodeProcess.env, FILTERS: JSON.stringify(filters) },
        encoding: "utf8",
      },
    );
    NodeAssert.equal(attempt.status, 1);
    NodeAssert.match(
      attempt.stderr,
      /Error: (?:Invalid test suite|Missing or invalid test filters)/u,
    );
  }
});

await NodeTest.test("hosted shards cover every lab once and keep exclusive files serial", () => {
  const shards = labShards();
  NodeAssert.equal(shards.length, 5);
  // Hosted runners can hold 443 themselves, so every lab that needs a gateway runs in DinD.
  NodeAssert.deepEqual(
    shards
      .slice(-2)
      .map((files) => files.map((file) => NodePath.basename(file, ".docker.test.ts"))),
    [["InstallDrill"], ["Gateway", "GatewayFence", "Hardening"]],
  );
  const labs = Array.from(NodeFS.globSync("packages/server/src/**/*.docker.test.ts"));
  NodeAssert.deepEqual(shards.flat().sort(), labs.sort());
  const unclassified = labs.filter((file) => !canShareEngine(file) && !requiresGateway(file));
  NodeAssert.deepEqual(
    unclassified.map((file) => NodePath.basename(file, ".docker.test.ts")).sort(),
    ["Exec", "Wake"],
    "Add a new lab to SHARED or GATEWAYS in DindPlan.ts, or here if it needs its own engine but no gateway",
  );
  for (const files of shards.slice(0, 2)) {
    NodeAssert.deepEqual(labArgs(files), ["--fileParallelism", "--maxWorkers=4", ...files]);
  }
  for (const files of shards.slice(2)) NodeAssert.deepEqual(labArgs(files), files);
  for (const name of ["Wake", "InstallDrill", "Gateway", "New"]) {
    const pair = [name + ".docker.test.ts", "Runs.docker.test.ts"];
    NodeAssert.deepEqual(labArgs(pair), pair);
  }
});

await NodeTest.test("lab preparation matches the chosen shard and build stages", () => {
  const { steps } = workflow("ci").jobs.labs;
  const prepare = steps.find((step) => step.id === "prepare");
  NodeAssert.equal(prepare.env.FILTERS, "${{ needs.plan.outputs.labs }}");
  NodeAssert.ok(prepare.run.includes("prepare-labs.mjs ${{ matrix.shard }}"));
  NodeAssert.ok(prepare.run.includes('wait "$prepare"'));
  NodeAssert.equal(
    steps.find((step) => step.name === "Warm Docker-in-Docker").if,
    dindShards.map((shard) => `matrix.shard == '${shard}'`).join(" || "),
  );
  for (const shard of dindShards) {
    NodeAssert.ok(prepare.run.includes(`"\${{ matrix.shard }}" != "${shard}"`));
  }
  NodeAssert.equal(
    steps.find((step) => step.with?.file === "docker/alloco.Dockerfile").with["build-contexts"],
    "${{ steps.prepare.outputs.contexts }}",
  );
  NodeAssert.equal(
    steps.find((step) => step.with?.file === "docker/gateway.Dockerfile").if,
    "steps.prepare.outputs.gateway == 'true'",
  );
});

await NodeTest.test("host labs refuse a persistent runner before invoking sudo", () => {
  const attempt = NodeChildProcess.spawnSync(
    NodeProcess.execPath,
    [".github/scripts/run-selected.mjs", "docker"],
    {
      env: {
        ...NodeProcess.env,
        RUNNER_ENVIRONMENT: "self-hosted",
        FILTERS: '["Wake.docker.test.ts"]',
      },
      encoding: "utf8",
    },
  );
  NodeAssert.equal(attempt.status, 1);
  NodeAssert.match(attempt.stderr, /Expected a hosted runner/u);
});

await NodeTest.test("stable browser and lab gates require the entire matrix to succeed", () => {
  const { jobs } = workflow("ci");
  for (const [gate, matrix] of [
    ["smoke", "browser"],
    ["docker", "labs"],
  ]) {
    const job = jobs[gate];
    NodeAssert.equal(job.if, "always() && needs.plan.outputs." + gate + " == 'true'");
    for (const result of ["success", "skipped", "cancelled", "failure"]) {
      const script = job.steps[0].run.replace("${{ needs." + matrix + ".result }}", result);
      NodeAssert.equal(
        NodeChildProcess.spawnSync("bash", ["-ec", script]).status,
        result === "success" ? 0 : 1,
      );
    }
  }
});

await NodeTest.test("recipe shards cover every recipe test file and every shipped recipe", () => {
  const { recipes } = workflow("recipes").jobs;
  NodeAssert.deepEqual(recipes.strategy.matrix.shard, recipeShards);
  NodeAssert.equal(recipes.strategy["fail-fast"], false);
  const steps = recipes.steps;
  const loginIdx = steps.findIndex((step) => step.uses === "./.github/actions/docker-hub");
  const prepareIdx = steps.findIndex((step) => step.id === "prepare");
  const buildIdx = steps.findIndex((step) => step.with?.file === "docker/alloco.Dockerfile");
  const runIdx = steps.findIndex((step) => step.name === "Shipped recipes");
  NodeAssert.ok(
    loginIdx >= 0 && loginIdx < prepareIdx && prepareIdx < buildIdx && buildIdx < runIdx,
  );
  NodeAssert.equal(
    steps[prepareIdx].run,
    "node .github/scripts/recipes.mjs prepare ${{ matrix.shard }}",
  );
  NodeAssert.equal(steps[buildIdx].with["build-contexts"], "${{ steps.prepare.outputs.contexts }}");
  NodeAssert.equal(steps[runIdx].run, "node .github/scripts/recipes.mjs run ${{ matrix.shard }}");

  const shards = planRecipeShards();
  NodeAssert.equal(shards.length, recipeShards.length);
  NodeAssert.deepEqual(shards[0], [
    "packages/server/src/app/docker-labs/Satisfactory.recipes.test.ts",
  ]);
  const files = Array.from(NodeFS.globSync(`packages/server/src/**/*${RECIPE_SUFFIX}`));
  NodeAssert.deepEqual(
    shards.flat().toSorted((a, b) => a.localeCompare(b)),
    files.toSorted((a, b) => a.localeCompare(b)),
  );

  // A recipe shipped without a live check would pass this gate unseen, and so would a skipped one.
  const sources = files.map((file) => NodeFS.readFileSync(file, "utf8")).join("\n");
  for (const file of files) {
    NodeAssert.doesNotMatch(
      NodeFS.readFileSync(file, "utf8"),
      /\.(?:skip|todo|only|skipIf|runIf)\b/u,
      `${file} skips or narrows its live recipe cases`,
    );
  }
  // BuiltinRecipes seeds .yaml and .yml alike.
  for (const recipe of NodeFS.globSync("recipes/*.{yaml,yml}")) {
    const slug = NodePath.basename(recipe).replace(/\.ya?ml$/u, "");
    NodeAssert.ok(sources.includes(`"${slug}"`), `no recipe test makes ${slug}`);
  }
});

await NodeTest.test(
  "recipe helper rejects invalid shards and persistent runners before sudo",
  () => {
    for (const args of [
      ["unknown", "1/3"],
      ["prepare", "4/3"],
      ["run", "bad"],
    ]) {
      const attempt = NodeChildProcess.spawnSync(
        NodeProcess.execPath,
        [".github/scripts/recipes.mjs", ...args],
        { encoding: "utf8" },
      );
      NodeAssert.equal(attempt.status, 1);
      NodeAssert.match(
        attempt.stderr,
        /Error: (?:Invalid recipe command|Missing or invalid recipe shard)/u,
      );
    }
    const persistent = NodeChildProcess.spawnSync(
      NodeProcess.execPath,
      [".github/scripts/recipes.mjs", "run", "1/3"],
      {
        env: { ...NodeProcess.env, RUNNER_ENVIRONMENT: "self-hosted" },
        encoding: "utf8",
      },
    );
    NodeAssert.equal(persistent.status, 1);
    NodeAssert.match(persistent.stderr, /Expected a hosted runner/u);
  },
);

await NodeTest.test("every Docker job pulls Docker Hub images through the mirror", () => {
  const jobs = ["ci", "recipes", "release"].flatMap((name) => Object.values(workflow(name).jobs));
  const docker = jobs.filter((job) => job.steps?.some((step) => step.uses?.startsWith("docker/")));
  NodeAssert.ok(docker.length >= 4);
  for (const { steps } of docker) {
    const access = steps.findIndex((step) => step.uses === "./.github/actions/docker-hub");
    const pull = steps.findIndex((step) => /^docker\/(?:setup-buildx|build-push)/u.test(step.uses));
    NodeAssert.ok(access >= 0 && access < pull);
    NodeAssert.ok(
      !steps.some((step) => step.uses?.startsWith("docker/login-action") && !step.with?.registry),
    );
    for (const step of steps.filter((step) =>
      step.uses?.startsWith("docker/setup-buildx-action"),
    )) {
      NodeAssert.match(
        step.with?.["buildkitd-config-inline"] ?? "",
        /mirrors = \["mirror\.gcr\.io"\]/u,
      );
    }
  }
});
