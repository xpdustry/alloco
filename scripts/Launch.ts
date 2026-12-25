import * as NodeProcess from "node:process";

import { readGitVersion } from "@alloco/server/system/ReleaseVersion.ts";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const INHERIT = { stdin: "inherit", stdout: "inherit", stderr: "inherit" } as const;

const run = (command: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    spawner.exitCode(ChildProcess.make(command, args, INHERIT)),
  );

const dev = run(NodeProcess.execPath, ["run", "--parallel", "dev:panel", "dev:fake"]);

const buildImage = Effect.suspend(() => {
  const version = readGitVersion({
    release: false,
    explicitTag: undefined,
    timestampSeconds: undefined,
  });
  return run("docker", [
    "build",
    "-f",
    "docker/alloco.Dockerfile",
    "--build-arg",
    `ALLOCO_VERSION=${version}`,
    "-t",
    "alloco",
    ".",
  ]);
});

const COMMANDS: Readonly<Record<string, typeof dev>> = { dev, "build-image": buildImage };

const main = Effect.gen(function* () {
  const name = NodeProcess.argv[2] ?? "";
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (command === undefined) {
    yield* Console.error(`usage: Launch.ts <${Object.keys(COMMANDS).join("|")}>`);
    return 2;
  }
  return yield* command;
}).pipe(
  Effect.flatMap((code) => (code === 0 ? Effect.void : Effect.sync(() => NodeProcess.exit(code)))),
);

main.pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
