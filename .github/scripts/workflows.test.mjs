import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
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
});
