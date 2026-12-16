import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";

// Keep paths out of shell interpolation. Include the deep project here so
// editing a single crash/property/model test actually exercises it.
const filters = JSON.parse(NodeProcess.env.FILTERS);
if (
  !Array.isArray(filters) ||
  !filters.length ||
  filters.some((file) => !/^[\w][\w./-]*$/u.test(file))
) {
  throw new Error("Missing or invalid test filters");
}
const args =
  NodeProcess.argv[2] === "docker"
    ? ["test:docker", "--jobs", "4", "--"]
    : ["exec", "vitest", "run"];
NodeChildProcess.execFileSync("pnpm", [...args, ...filters], { stdio: "inherit" });
