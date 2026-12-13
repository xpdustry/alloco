/**
 * Detects when a command runs inside the node container (via `docker exec`) so container-replacing
 * commands (`alloco install`, `alloco update run`) refuse before killing themselves mid-run.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { OfflineFailed } from "./Failure.ts";

export type InitCommand = Effect.Effect<ReadonlyArray<string>, never, FileSystem.FileSystem>;

export const liveInit: InitCommand = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.readFileString("/proc/1/cmdline"),
).pipe(
  Effect.map((cmdline) => cmdline.split("\0").filter((arg) => arg !== "")),
  Effect.orElseSucceed((): ReadonlyArray<string> => []),
);

export const refuseInsideNode = Effect.fn("Init.refuseInsideNode")(function* (
  init: InitCommand,
  command: string,
  /** The whole command to run on the host instead, when it is known. */
  instead?: string,
) {
  const argv = yield* init;
  if (!argv.some((arg) => arg.endsWith("app/Boot.mjs") || arg.endsWith("app/Boot.ts"))) return;
  return yield* OfflineFailed.make({
    detail:
      instead === undefined
        ? `Replacing the node would stop this command. Run \`${command}\` in a separate container with docker run --rm, not docker exec. Use the command printed by install.sh.`
        : `Replacing the node would stop this command. Run it on the host instead: ${instead}`,
  });
});
