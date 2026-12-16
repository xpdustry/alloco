import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeProcess from "node:process";
import * as NodeTest from "node:test";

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

await NodeTest.test("release checks its own manifest and publishes the installer unchanged", () => {
  const commands = workflow("release")
    .jobs.release.steps.map((step) => step.run)
    .join("\n");
  NodeAssert.match(
    commands,
    /bash install\/install\.sh --server --manifest manifest\.json .*--dry-run/u,
  );
  NodeAssert.match(commands, /gh release create.*manifest\.json install\/install\.sh/su);
  NodeAssert.match(commands, /--generate-notes/u);
  NodeAssert.match(commands, /--notes-start-tag "\$PREVIOUS_TAG"/u);
});

await NodeTest.test("triage only blocks merges included since the previous release", () => {
  const { prepare } = workflow("release").jobs;
  const triage = prepare.steps.find((step) => step.id === "triage").run;
  // The target tag already exists. The branch has advanced since it was cut.
  const result = NodeChildProcess.spawnSync("bash", ["-eo", "pipefail"], {
    encoding: "utf8",
    input: `
    repo=$(mktemp -d)
    trap 'cat "$repo/outputs"; rm -rf "$repo"' EXIT
    cd "$repo"
    git init -q
    git config user.name test
    git config user.email test@example.org
    git config commit.gpgsign false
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
