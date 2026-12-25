import * as NodeProcess from "node:process";

import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { parseVersion, readGitVersion } from "@alloco/server/system/ReleaseVersion.ts";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { compileCli } from "./Bundle.ts";

class BuildFailed extends Schema.TaggedError<BuildFailed>()("BuildFailed", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const failed = (detail: string) => BuildFailed.make({ detail });

const output = Effect.fn("BuildCli.output")(
  function* (command: string, args: ReadonlyArray<string>) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, { stdin: "ignore", stderr: "inherit" }),
    );
    const printed = yield* child.stdout.pipe(Stream.decodeText, Stream.mkString);
    const code = yield* child.exitCode;
    if (code !== 0) return yield* failed(`${command} ${args.join(" ")} exited ${code}`);
    return printed;
  },
  Effect.scoped,
  Effect.catchTags({
    PlatformError: (error) => Effect.fail(failed(error.message)),
  }),
);

const build = Effect.fn("BuildCli.build")(function* (args: {
  readonly version: string;
  readonly outDir: string;
  readonly arch: "x64" | "arm64";
}) {
  if (parseVersion(args.version) === undefined) {
    return yield* failed(
      `--version ${args.version} is not YYYY.M.BUILD or YYYY.M.BUILD-dev, without a v`,
    );
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const name = `alloco-linux-${args.arch}`;
  const work = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-build-cli-" });
  const built = path.join(work, name);
  yield* Effect.tryPromise({
    try: () => compileCli(args.version, built, args.arch),
    catch: (cause) => failed(`Cannot compile the CLI. ${String(cause)}`),
  });
  if (NodeProcess.arch === args.arch && NodeProcess.platform === "linux") {
    const printed = yield* output(built, ["--version"]);
    if (printed.trim() !== `alloco v${args.version}`) {
      return yield* failed(
        `The built binary reported "${printed.trim()}". Expected alloco v${args.version}.`,
      );
    }
  }

  const binary = path.resolve(args.outDir, name);
  yield* fs.makeDirectory(path.dirname(binary), { recursive: true });
  yield* fs.copyFile(built, binary);
  const digest = yield* Effect.map(fs.readFile(binary), Crypto.sha256Hex);
  yield* fs.writeFileString(`${binary}.sha256`, `${digest}  ${name}\n`);
  yield* Console.log(`${binary} (sha256 ${digest})`);
}, Effect.scoped);

const command = Command.make(
  "bun run build:cli",
  {
    version: Flag.String("version").pipe(
      Flag.withDescription("Version without a v (defaults to the Git checkout's version)"),
      Flag.withDefault(Effect.sync(() => readGitVersion({ release: false }))),
    ),
    outDir: Flag.String("out-dir").pipe(
      Flag.withDescription("Where the binary and checksum go"),
      Flag.withDefault("dist/cli"),
    ),
    arch: Flag.Literals("arch", ["x64", "arm64"]).pipe(
      Flag.withDescription("Linux target architecture"),
      Flag.withDefault(NodeProcess.arch === "arm64" ? "arm64" : "x64"),
    ),
  },
  (args) =>
    build(args).pipe(
      Effect.catchTags({
        BuildFailed: (error) =>
          Console.error(`error: ${error.detail}`).pipe(
            Effect.andThen(Effect.sync(() => NodeProcess.exit(1))),
          ),
      }),
    ),
);

Command.runWith(command, { version: "0.0.0" })(NodeProcess.argv.slice(2)).pipe(
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
