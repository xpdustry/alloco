/** `bun scripts/PrintVersion.ts [--release] [--tag vYYYY.M.BUILD]` prints this checkout's version. */
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";

import { readGitVersion } from "./GitVersion.ts";

const { values } = NodeUtil.parseArgs({
  options: { release: { type: "boolean", default: false }, tag: { type: "string" } },
});
NodeProcess.stdout.write(`${readGitVersion(values)}\n`);
