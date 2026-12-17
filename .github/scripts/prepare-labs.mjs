import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";

import { VERSION } from "../../packages/contract/src/Version.ts";
import {
  LAB_IMAGES,
  labImageTag,
  UPSTREAM_IMAGES,
} from "../../packages/server/src/app/docker-labs/CheckoutImages.ts";
import { requiresGateway } from "../../packages/server/src/app/docker-labs/DindPlan.ts";
import { filtersFor } from "./run-selected.mjs";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const shard = NodeProcess.argv[2];
const files = filtersFor(shard === "selected" ? undefined : shard);

// Build each tag once before workers can race to replace it on the same engine.
async function build({ name, dockerfile }) {
  const result = exec("docker", ["build", "--quiet", "--tag", labImageTag(name, dockerfile), "-"]);
  result.child.stdin.end(dockerfile);
  await result;
}

// The DinD harness prepares everything else these labs need.
const nested = files.every(requiresGateway);
const gateway = files.some(requiresGateway);
const output = (line) => NodeFS.appendFileSync(NodeProcess.env.GITHUB_OUTPUT, line + "\n");
output(`version=${VERSION}`);
output(`gateway=${gateway}`);

if (!nested) {
  await Promise.all([
    ...LAB_IMAGES.map(build),
    ...UPSTREAM_IMAGES.map((image) => exec("docker", ["pull", "--quiet", image])),
    exec("pnpm", ["build:server"]),
    exec("pnpm", ["build:panel"]),
  ]);

  // Override the two build stages with the same bundles built from the runner's
  // locked install. The Image job still builds every stage with a stamped version.
  const context = NodeFS.mkdtempSync(NodePath.join(NodeProcess.env.RUNNER_TEMP, "bundles-"));
  for (const name of ["server", "panel"]) {
    const dir = "packages/" + name + "/dist";
    NodeFS.cpSync(dir, NodePath.join(context, "app", dir), { recursive: true });
  }
  output(`contexts<<EOF\nserver=${context}\npanel=${context}\nEOF`);
}
