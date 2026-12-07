import * as NodeProcess from "node:process";

import { run } from "./Run.ts";

process.exitCode = await run(
  NodeProcess.argv.slice(2),
  {
    stdout: (text) => NodeProcess.stdout.write(text),
    stderr: (text) => NodeProcess.stderr.write(text),
  },
  NodeProcess.env,
);
