import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeTest from "node:test";

import { incremental, matrices, outputs, plan } from "./plan-ci.mjs";
import {
  canShareEngine,
  LAB_SUFFIX,
  labRuns,
  packLabs,
  SHARED_LABS,
  WEIGHTS,
} from "./run-selected.mjs";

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

  // Both fresh installs and self-updates fetch this asset from the published release.
  const publish = jobs.release.steps.find((step) => step.run?.includes("gh release create"));
  const args = NodeChildProcess.execFileSync("bash", ["-e"], {
    encoding: "utf8",
    env: { PATH: NodeProcess.env.PATH, TAG: "v2026.12.0", RELEASE_SHA: "verified" },
    input: `
      PATH=/nonexistent
      gh() { printf '%s\\n' "$@"; }
      ${publish.run}
    `,
  })
    .trimEnd()
    .split("\n");
  NodeAssert.ok(args.includes("manifest.json"));
  NodeAssert.equal(args[args.indexOf("--target") + 1], "verified");
});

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
  NodeAssert.match(job.if, /!cancelled\(\)/u);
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
  NodeAssert.match(check.if, /!cancelled\(\)/u);
  const gates = { unit: "unit", deep: "deep", root: "root", browser: "smoke", labs: "run_labs" };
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

await NodeTest.test("an identical squash merge passes Check with only cheap jobs", () => {
  const { jobs } = workflow("ci");
  const full = plan([]);
  const all = new Set([
    ...matrices(full).unit_shards.map((shard) => "Unit tests (" + shard + ")"),
    "Deep tests",
    ...matrices(full).browser_shards.map((shard) => "Browser (" + shard + ")"),
    ...matrices(full).lab_shards.map((shard) => "Labs (" + shard + ")"),
  ]);
  // The empty delta of an unchanged tree, as planMerge computes it.
  const selected = incremental(full, plan(["README.md"]), all, true);
  const planned = Object.fromEntries(
    Object.entries(outputs(selected, "a".repeat(40))).map(([key, value]) => [
      key,
      Array.isArray(value) ? JSON.stringify(value) : String(value),
    ]),
  );
  const ran = new Set(["plan", "static", "image"]);
  const needs = Object.fromEntries(
    jobs.check.needs.map((name) => [name, { result: ran.has(name) ? "success" : "skipped" }]),
  );
  needs.plan.outputs = planned;
  const run = NodeChildProcess.spawnSync("bash", ["-ec", jobs.check.steps[0].run], {
    env: { ...NodeProcess.env, RESULTS: JSON.stringify(needs) },
  });
  NodeAssert.equal(run.status, 0, run.stdout + run.stderr);
  NodeAssert.equal(planned.cli, "false");

  // Only master pushes look for a merged PR. Releases and PRs never do.
  const env = jobs.plan.steps.find((step) => step.id === "plan").env;
  for (const term of [
    "github.workflow == 'CI'",
    "github.event_name == 'push'",
    "github.ref == 'refs/heads/master'",
    "!inputs.ref",
    "inputs.mode != 'release'",
  ])
    NodeAssert.ok(env.MERGED_SHA.includes(term), term);
  NodeAssert.equal(jobs.plan.permissions["pull-requests"], "read");
  NodeAssert.equal(workflow("release").jobs.verify.permissions["pull-requests"], "read");
});

await NodeTest.test("only complete suites report the merge-tree checkpoint", () => {
  const { jobs } = workflow("ci");
  for (const key of ["unit", "deep", "labs", "browser"]) {
    const job = jobs[key];
    const marker = job.steps.find(
      (step) => step.name === "Full suite at ${{ needs.plan.outputs.checkpoint }}",
    );
    NodeAssert.match(marker.run, key === "labs" ? /run-selected.mjs labs/u : /^bun run test/u);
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
        "bun .github/scripts/run-selected.mjs " + (key === "unit" ? "unit" : "labs"),
      );
    }
    NodeAssert.ok(jobs.check.needs.includes(key));
  }
  NodeAssert.deepEqual(jobs["labs-result"].needs, ["plan", "labs"]);
  NodeAssert.deepEqual(jobs.smoke.needs, ["plan", "browser"]);
  NodeAssert.deepEqual(matrices(plan([])), {
    unit_shards: ["1/3", "2/3", "3/3"],
    browser_shards: [
      "1/8",
      "2/8",
      "3/8",
      "4/8",
      "5/8",
      "6/8",
      "7/8",
      "8/8",
      "webkit",
      "firefox 1/2",
      "firefox 2/2",
    ],
    lab_shards: ["1/6", "2/6", "3/6", "4/6", "5/6", "6/6"],
  });
  const selected = matrices(
    plan(["packages/cli/src/CliRender.test.ts", "packages/labs/src/containerd/VolumeTrees.ts"]),
  );
  NodeAssert.deepEqual(selected.unit_shards, ["selected"]);
  NodeAssert.deepEqual(selected.lab_shards, ["selected"]);
  NodeAssert.equal(workflow("release").jobs.verify.permissions.actions, "read");
});

await NodeTest.test("the browser shards run every Playwright project", async () => {
  const { default: config } = await import("../../packages/panel/playwright.config.ts");
  const runs = workflow("ci").jobs.browser.steps.flatMap((step) => step.run ?? []);
  const named = runs.flatMap((run) =>
    [...run.matchAll(/--project ([\w-]+)/gu)].map(([, name]) => name),
  );
  const apart = matrices(plan([])).browser_shards.filter((shard) => !shard.includes("/"));
  NodeAssert.deepEqual(
    new Set([...named, ...apart]),
    new Set(config.projects.map(({ name }) => name)),
  );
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
    [["labs", "3/2"], ["should-not-run"]],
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
      /error: (?:Invalid test suite|Missing or invalid test filters)/u,
    );
  }
});

await NodeTest.test("hosted shards cover every lab once", () => {
  const shards = packLabs();
  NodeAssert.equal(shards.length, 6);
  NodeAssert.ok(shards.every((files) => files.length > 0));
  const labs = Array.from(NodeFS.globSync(`packages/labs/src/containerd/*${LAB_SUFFIX}`));
  NodeAssert.deepEqual(
    shards.flat().toSorted((a, b) => a.localeCompare(b)),
    labs.toSorted((a, b) => a.localeCompare(b)),
  );
  for (const files of shards) NodeAssert.equal(new Set(files.map(canShareEngine)).size, 1);

  const drill = shards.findIndex((files) => files.some((file) => file.includes("InstallDrill")));
  const gateway = workflow("ci").jobs.labs.steps.find((step) => step.id === "gateway");
  NodeAssert.ok(gateway.if.includes(`matrix.shard == '${drill + 1}/${shards.length}'`));
});

await NodeTest.test("every weight and shared lab names a lab that exists", () => {
  for (const name of [...Object.keys(WEIGHTS), ...SHARED_LABS])
    NodeAssert.ok(
      NodeFS.existsSync(`packages/labs/src/containerd/${name}${LAB_SUFFIX}`),
      `There is no lab ${name}`,
    );
});

await NodeTest.test("every path that starts a workflow names files that exist", () => {
  for (const file of NodeFS.globSync(".github/workflows/*.yaml")) {
    const { push, pull_request } = workflow(NodePath.basename(file, ".yaml")).on;
    for (const path of [push, pull_request].flatMap((event) => event?.paths ?? []))
      NodeAssert.ok(
        NodeFS.globSync(path).length,
        `${file} waits for ${path}, which does not exist`,
      );
  }
});

await NodeTest.test("a lab that changes containerd for the whole host never shares it", () => {
  const labs = NodeFS.globSync(`packages/labs/src/containerd/*${LAB_SUFFIX}`);
  const disruptive = labs.filter((file) =>
    /restartContainerd|systemctl|buildCheckoutImage|buildNode/u.test(
      NodeFS.readFileSync(file, "utf8"),
    ),
  );
  NodeAssert.ok(disruptive.length >= 3);
  NodeAssert.deepEqual(disruptive.filter(canShareEngine), []);
});

await NodeTest.test("selected labs run in parallel first, then the ones that need the host", () => {
  const dir = "packages/labs/src/containerd/";
  const [gateway, engine, unlisted] = ["Gateway", "Engine", "Unlisted"].map(
    (name) => dir + name + LAB_SUFFIX,
  );
  const parallel = ["--fileParallelism", "--maxWorkers=4", gateway];
  NodeAssert.deepEqual(labRuns([engine, gateway, unlisted]), [
    parallel,
    ["--no-file-parallelism", engine, unlisted],
  ]);
  NodeAssert.deepEqual(labRuns([gateway]), [parallel]);
  const restart = dir + "Gateway.restart" + LAB_SUFFIX;
  NodeAssert.deepEqual(labRuns([restart]), [["--no-file-parallelism", restart]]);
});

await NodeTest.test("each job that provisions containerd restores its downloads first", () => {
  const jobs = [workflow("ci").jobs.labs, workflow("recipes").jobs.recipes];
  for (const { steps } of jobs) {
    const restore = steps.findIndex((step) => step.with?.path === "/var/cache/alloco-provision");
    const provision = steps.findIndex((step) => step.run?.includes("provision.sh"));
    NodeAssert.ok(restore >= 0 && restore < provision);
    NodeAssert.equal(
      steps[restore - 1].run,
      'sudo install -d -o "$USER" /var/cache/alloco-provision',
    );
    NodeAssert.match(steps[restore].uses, /^actions\/cache@[0-9a-f]{40}$/u);
    NodeAssert.match(steps[restore].with.key, /runner\.arch.*hashFiles\('.*provision\.sh'\)/u);
  }
});

await NodeTest.test("labs refuse a persistent runner before invoking sudo", () => {
  for (const args of [["labs"], ["labs", "1/6"]]) {
    const attempt = NodeChildProcess.spawnSync(
      NodeProcess.execPath,
      [".github/scripts/run-selected.mjs", ...args],
      {
        env: {
          ...NodeProcess.env,
          RUNNER_ENVIRONMENT: "self-hosted",
          FILTERS: '["Engine.containerd.test.ts"]',
        },
        encoding: "utf8",
      },
    );
    NodeAssert.equal(attempt.status, 1);
    NodeAssert.match(attempt.stderr, /Expected a hosted runner/u);
  }
});

await NodeTest.test("stable browser and lab gates require the entire matrix to succeed", () => {
  const { jobs } = workflow("ci");
  for (const [gate, output, matrix] of [
    ["smoke", "smoke", "browser"],
    ["labs-result", "run_labs", "labs"],
  ]) {
    const job = jobs[gate];
    NodeAssert.equal(job.if, "${{ !cancelled() && needs.plan.outputs." + output + " == 'true' }}");
    for (const result of ["success", "skipped", "cancelled", "failure"]) {
      const script = job.steps[0].run.replace("${{ needs." + matrix + ".result }}", result);
      NodeAssert.equal(
        NodeChildProcess.spawnSync("bash", ["-ec", script]).status,
        result === "success" ? 0 : 1,
      );
    }
  }
});

await NodeTest.test("recipe shards all have work, and cover every shipped recipe", () => {
  const { recipes } = workflow("recipes").jobs;
  const { shard } = recipes.strategy.matrix;
  const files = Array.from(NodeFS.globSync("packages/labs/src/containerd/*.recipes.test.ts"));
  NodeAssert.deepEqual(
    new Set(shard.flatMap((names) => names.split(" "))),
    new Set(files.map((file) => NodePath.basename(file, ".recipes.test.ts"))),
  );

  // A recipe shipped without a live check would pass this gate unseen, and so would a skipped one.
  const sources = files.map((file) => NodeFS.readFileSync(file, "utf8")).join("\n");
  NodeAssert.doesNotMatch(sources, /\.(?:skip|todo|only|skipIf|runIf)\b/u);
  // BuiltinRecipes seeds .yaml and .yml alike.
  for (const recipe of NodeFS.globSync("recipes/*.{yaml,yml}")) {
    const slug = NodePath.basename(recipe).replace(/\.ya?ml$/u, "");
    NodeAssert.ok(sources.includes(`"${slug}"`), `no recipe test makes ${slug}`);
  }
});

await NodeTest.test("every Docker job pulls Docker Hub images through the mirror", () => {
  const jobs = ["ci", "recipes", "release"].flatMap((name) => Object.values(workflow(name).jobs));
  const docker = jobs.filter((job) => job.steps?.some((step) => step.uses?.startsWith("docker/")));
  NodeAssert.ok(docker.length >= 2);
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

await NodeTest.test("the labs' containerd pulls Docker Hub images through the mirror", () => {
  const provision = NodeFS.readFileSync("packages/labs/src/containerd/provision.sh", "utf8");
  const written = (file) => provision.split(`cat >${file} <<'TOML'\n`)[1]?.split("\nTOML\n")[0];
  NodeAssert.match(
    written("/etc/containerd/certs.d/docker.io/hosts.toml") ?? "",
    /\[host\."https:\/\/mirror\.gcr\.io"\]\n  capabilities = \["pull", "resolve"\]/u,
  );
  NodeAssert.match(
    written("/etc/buildkit/buildkitd.toml") ?? "",
    /mirrors = \["mirror\.gcr\.io"\]/u,
  );
});
