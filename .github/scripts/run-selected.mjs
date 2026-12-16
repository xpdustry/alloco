import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import { LAB_SUFFIX, pack } from "../../packages/server/src/app/docker-labs/DindPlan.ts";

// Use the same inventory and weights as Dind. It still schedules shared and
// exclusive engines independently inside each runner.
export function labShards() {
  const files = NodeChildProcess.execFileSync("git", ["ls-files", "-z", "packages/server/src"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file.endsWith(LAB_SUFFIX));
  return pack(files, 2).map((bin) => bin.files);
}

if (import.meta.url === NodeURL.pathToFileURL(NodeProcess.argv[1]).href) {
  // Keep paths out of shell interpolation. Include the deep project here so
  // editing a single crash/property/model test actually exercises it.
  const [suite, shard] = NodeProcess.argv.slice(2);
  const filters = shard ? labShards()[Number(shard) - 1] : JSON.parse(NodeProcess.env.FILTERS);
  if (
    !Array.isArray(filters) ||
    !filters.length ||
    filters.some((file) => !/^[\w][\w./-]*$/u.test(file))
  ) {
    throw new Error("Missing or invalid test filters");
  }
  const args =
    suite === "docker" ? ["test:docker", "--jobs", "4", "--"] : ["exec", "vitest", "run"];
  NodeChildProcess.execFileSync("pnpm", [...args, ...filters], { stdio: "inherit" });
}
