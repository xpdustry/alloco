/**
 * Prints the computed release or dev version for the current git checkout.
 *
 * Usage:
 *   node packages/server/src/app/PrintVersion.ts [--release] [--tag vYYYY.M.BUILD] [--timestamp UNIX]
 */
import * as NodeProcess from "node:process";

import { readGitVersion } from "#system/ReleaseVersion.ts";

const args = NodeProcess.argv.slice(2);
let release = false;
let explicitTag: string | undefined;
let timestampSeconds: number | undefined;

for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === undefined) continue;
  if (arg === "--release") {
    release = true;
  } else if (arg === "--tag") {
    explicitTag = args[++index];
  } else if (arg.startsWith("--tag=")) {
    explicitTag = arg.slice("--tag=".length);
  } else if (arg === "--timestamp") {
    const raw = args[++index];
    timestampSeconds = Number(raw);
    if (!Number.isFinite(timestampSeconds)) {
      NodeProcess.stderr.write(`Invalid --timestamp: ${raw ?? ""}\n`);
      NodeProcess.exit(1);
    }
  } else if (arg.startsWith("--timestamp=")) {
    const raw = arg.slice("--timestamp=".length);
    timestampSeconds = Number(raw);
    if (!Number.isFinite(timestampSeconds)) {
      NodeProcess.stderr.write(`Invalid --timestamp: ${raw}\n`);
      NodeProcess.exit(1);
    }
  } else {
    NodeProcess.stderr.write(`Unknown argument: ${arg}\n`);
    NodeProcess.exit(1);
  }
}

try {
  const version = readGitVersion({ release, explicitTag, timestampSeconds });
  NodeProcess.stdout.write(`${version}\n`);
} catch (error) {
  NodeProcess.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  NodeProcess.exit(1);
}
