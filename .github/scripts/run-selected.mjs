import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";

import {
  canShareEngine,
  LAB_SUFFIX,
  pack,
  requiresGateway,
} from "../../packages/server/src/app/docker-labs/DindPlan.ts";
import { dockerShards } from "./plan-ci.mjs";

export const dindShards = dockerShards.slice(-2);

// Each hosted runner owns one engine. Split the serial labs separately so
// restarts never overlap with another file. Labs that need a gateway take the last
// two shards, whose DinD harness gives them ports 80 and 443 of their own.
export function labShards() {
  const files = NodeChildProcess.execFileSync("git", ["ls-files", "-z", "packages/server/src"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file.endsWith(LAB_SUFFIX));
  const nested = files.filter(requiresGateway);
  const host = files.filter((file) => !requiresGateway(file));
  const shared = host.filter(canShareEngine);
  const serial = host.filter((file) => !canShareEngine(file));
  const filesOf = (labs, shards) => pack(labs, shards).map((bin) => bin.files);
  const hosted = dockerShards.length - dindShards.length;
  return [...filesOf(shared, hosted - 1), serial, ...filesOf(nested, dindShards.length)];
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
  if (suite === "docker") {
    // A selection can mix both kinds.
    const nested = filters.filter(requiresGateway);
    const host = filters.filter((file) => !requiresGateway(file));
    // These tests restart Docker. Never run on a contributor's workstation or a persistent runner.
    if (host.length && NodeProcess.env.RUNNER_ENVIRONMENT !== "github-hosted")
      throw new Error("Expected a hosted runner");
    if (nested.length) {
      NodeChildProcess.execFileSync("pnpm", ["test:docker", "--jobs", "1", "--", ...nested], {
        stdio: "inherit",
        env: {
          ...NodeProcess.env,
          ALLOCO_LAB_WORKER_IMAGE: "alloco-lab/alloco:checkout",
          ALLOCO_LAB_GATEWAY_IMAGE: "alloco-lab/alloco-gateway:checkout",
        },
      });
    }
    if (host.length) {
      NodeChildProcess.execFileSync(
        "sudo",
        [
          "env",
          "PATH=" + NodeProcess.env.PATH,
          "ALLOCO_LAB_WORKER_IMAGE=alloco-lab/alloco:checkout",
          "pnpm",
          "test:docker",
          "--host",
          "--",
          ...labArgs(host),
        ],
        { stdio: "inherit" },
      );
    }
  } else {
    // Include the deep project so a single crash/property/model test actually runs.
    NodeChildProcess.execFileSync("pnpm", ["exec", "vitest", "run", ...filters], {
      stdio: "inherit",
    });
  }
}
