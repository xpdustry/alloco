/**
 * Cross-platform entrypoint for root scripts that need an environment variable or a computed
 * argument, which `cmd.exe` cannot express inline.
 *
 * Usage:
 *   node packages/server/src/app/Launch.ts dev          (`pnpm dev`)
 *   node packages/server/src/app/Launch.ts build-image  (`pnpm build:image`)
 */
import * as NodeProcess from "node:process";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { readGitVersion } from "#system/ReleaseVersion.ts";

const INHERIT = { stdin: "inherit", stdout: "inherit", stderr: "inherit" } as const;

const run = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly env?: Record<string, string>; readonly shell?: boolean } = {},
) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    spawner.exitCode(
      ChildProcess.make(command, args, {
        ...INHERIT,
        env: options.env ?? {},
        extendEnv: true,
        ...(options.shell === true ? { shell: true } : {}),
      }),
    ),
  );

/**
 * The pnpm running this script: `npm_execpath` is pnpm's own executable, or its JavaScript entry
 * when installed through npm or corepack, which Windows cannot spawn without `node`.
 */
const pnpm = Effect.map(Config.option(Config.NonEmptyString("npm_execpath")), (execPath) =>
  Option.match(execPath, {
    onNone: () => ({ command: "pnpm", prefix: [], shell: NodeProcess.platform === "win32" }),
    onSome: (path) =>
      /\.[cm]?js$/iu.test(path)
        ? { command: NodeProcess.execPath, prefix: [path], shell: false }
        : { command: path, prefix: [], shell: false },
  }),
);

/** The panel's dev server and a fake node, signed in as the fake admin. */
const dev = Effect.flatMap(pnpm, ({ command, prefix, shell }) =>
  run(command, [...prefix, "run", "--stream", "/^(dev:panel|dev:fake)$/"], {
    env: { ALLOCO_DEV_AUTO_LOGIN: "1" },
    shell,
  }),
);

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

main.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
