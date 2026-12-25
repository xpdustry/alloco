import { run } from "./WorkerCli.ts";
import { StoppedOnRequest } from "./WorkerRefusals.ts";

const args = process.argv.slice(2);
const stopping = new AbortController();
// Asks a compress to stop, and may come more than once. Every other job ignores it, as a container's
// first process does a signal it has no handler for.
if (args[0] === "compress") process.on("SIGTERM", () => stopping.abort(new StoppedOnRequest()));

process.exitCode = await run(
  args,
  {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
  process.env,
  stopping.signal,
);
