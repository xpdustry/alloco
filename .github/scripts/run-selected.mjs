import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";

import {
  canShareEngine,
  LAB_SUFFIX,
  pack,
} from "../../packages/server/src/app/docker-labs/DindPlan.ts";
import { dockerShards } from "./plan-ci.mjs";

export const dindShard = dockerShards.at(-1);

// Each hosted runner owns one engine. Split the serial labs separately so
// restarts and fixed host ports never overlap with another file.
export function labShards() {
  const files = NodeChildProcess.execFileSync("git", ["ls-files", "-z", "packages/server/src"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file.endsWith(LAB_SUFFIX));
  // Exercise the local DinD harness and unmodified Dockerfile with a real contained worker.
  const nested = files.filter((file) => file.endsWith("/Hardening.docker.test.ts"));
  const host = files.filter((file) => !nested.includes(file));
  const shared = host.filter(canShareEngine);
  const serial = host.filter((file) => !canShareEngine(file));
  const hosted = [...pack(shared, dockerShards.length - 3), ...pack(serial, 2)];
  return [...hosted.map((bin) => bin.files), nested];
}

export function labArgs(files) {
  return files.length > 1 && files.every(canShareEngine)
    ? ["--fileParallelism", "--maxWorkers=4", ...files]
    : files;
}

export function filtersFor(shard) {
  const filters = shard
    ? labShards()[dockerShards.indexOf(shard)]
    : JSON.parse(NodeProcess.env.FILTERS);
  if (
    !Array.isArray(filters) ||
    !filters.length ||
    filters.some((file) => typeof file !== "string" || !/^[\w][\w./-]*$/u.test(file))
  ) {
    throw new Error("Missing or invalid test filters");
  }
  return filters;
}

if (import.meta.main) {
  const [suite, shard] = NodeProcess.argv.slice(2);
  if (suite !== "docker" && (suite !== "unit" || shard)) throw new Error("Invalid test suite");
  const filters = filtersFor(shard);
  if (shard === dindShard) {
    NodeChildProcess.execFileSync("pnpm", ["test:docker", "--jobs", "1", "--", ...filters], {
      stdio: "inherit",
      env: {
        ...NodeProcess.env,
        ALLOCO_LAB_WORKER_IMAGE: "alloco-lab/alloco:checkout",
        ALLOCO_LAB_GATEWAY_IMAGE: "alloco-lab/alloco-gateway:checkout",
      },
    });
  } else if (suite === "docker") {
    // These tests restart Docker. Never run on a contributor's workstation or a persistent runner.
    if (NodeProcess.env.RUNNER_ENVIRONMENT !== "github-hosted")
      throw new Error("Expected a hosted runner");
    NodeChildProcess.execFileSync(
      "sudo",
      [
        "env",
        "PATH=" + NodeProcess.env.PATH,
        "ALLOCO_LAB_WORKER_IMAGE=alloco-lab/alloco:checkout",
        "ALLOCO_LAB_GATEWAY_IMAGE=alloco-lab/alloco-gateway:checkout",
        "pnpm",
        "test:docker",
        "--host",
        "--",
        ...labArgs(filters),
      ],
      { stdio: "inherit" },
    );
  } else {
    // Include the deep project so a single crash/property/model test actually runs.
    NodeChildProcess.execFileSync("pnpm", ["exec", "vitest", "run", ...filters], {
      stdio: "inherit",
    });
  }
}
