/**
 * Builds the standalone `alloco` CLI for this machine's architecture: `Cli.ts` bundled into one
 * module and embedded in the node running this script (a Node single executable application), with
 * its checksum in `sha256sum`'s format.
 *
 * Usage: pnpm build:cli [--version YYYY.M.BUILD] [--out-dir DIR] [--node PATH]
 *
 * The binary needs the shared libraries its node does, so `--node` (default: this one) must be an
 * official build from nodejs.org: a distribution's links to libraries only it has, and is refused.
 */
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import { FileMode } from "@alloco/contract";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Esbuild from "esbuild";

import * as Crypto from "#crypto/Crypto.ts";
import { parseVersion, readGitVersion } from "#system/ReleaseVersion.ts";

import { inlineSkills } from "./Bundle.ts";

const SERVER = NodeURL.fileURLToPath(new URL("../..", import.meta.url));
const VERSION_FILE = NodeURL.fileURLToPath(
  new URL("../../../contract/src/Version.ts", import.meta.url),
);
const VERSION_LINE = /^export const VERSION = ".*";$/mu;
const EXECUTABLE = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});

class BuildFailed extends Schema.TaggedError<BuildFailed>()("BuildFailed", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const failed = (detail: string) => BuildFailed.make({ detail });

const BaseNode = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String,
    platform: Schema.String,
    arch: Schema.String,
    shared: Schema.Array(Schema.String),
  }),
);
const decodeBaseNode = Schema.decodeUnknownEffect(BaseNode);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** What the base node is, and the libraries it shares with its system instead of carrying them. */
const DESCRIBE = `JSON.stringify({
  version: process.version,
  platform: process.platform,
  arch: process.arch,
  shared: Object.entries(process.config.variables)
    .filter(([name, value]) => name.startsWith("node_shared") && String(value) === "true")
    .map(([name]) => name),
})`;

/** What `command` printed on stdout; its stderr is this script's. */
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

const baseNode = Effect.fn("BuildCli.baseNode")(function* (node: string) {
  const base = yield* output(node, ["-p", DESCRIBE]).pipe(
    Effect.flatMap(decodeBaseNode),
    Effect.mapError(() => failed(`${node} is not a working node`)),
  );
  if (base.platform !== "linux" || (base.arch !== "x64" && base.arch !== "arm64")) {
    return yield* failed(`no alloco binary is published for ${base.platform}-${base.arch}`);
  }
  if (base.shared.length > 0) {
    return yield* failed(
      `${node} links to ${base.shared.length} libraries of its distribution's own, so a binary built on it would run nowhere else: pass --node with an official build from nodejs.org`,
    );
  }
  return base;
});

/** `@alloco/contract`'s `Version.ts` as the bundle gets it, so the checkout keeps its own. */
const stamped = Effect.fn("BuildCli.stamped")(function* (version: string) {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.readFileString(VERSION_FILE);
  if (!VERSION_LINE.test(source)) return yield* failed(`${VERSION_FILE} has no VERSION to stamp`);
  return source.replace(VERSION_LINE, `export const VERSION = "${version}";`);
});

const stampVersion = (contents: string): Esbuild.Plugin => ({
  name: "stamp-version",
  setup: (build) => {
    // No `u` flag: esbuild runs filters in Go, which has none.
    build.onLoad({ filter: /[\\/]contract[\\/]src[\\/]Version\.ts$/ }, () => ({
      contents,
      loader: "ts",
    }));
  },
});

const bundle = (versionSource: string, outfile: string) =>
  Effect.tryPromise({
    try: () =>
      Esbuild.build({
        absWorkingDir: SERVER,
        entryPoints: ["src/app/Cli.ts"],
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node26",
        // The rest as `Bundle.ts` has it, for the same reasons.
        mainFields: ["module", "main"],
        banner: {
          js: 'import { createRequire as __allocoRequire } from "node:module"; const require = __allocoRequire(import.meta.url);',
        },
        keepNames: true,
        legalComments: "none",
        logLevel: "warning",
        external: ["undici"],
        plugins: [stampVersion(versionSource), inlineSkills()],
      }),
    catch: (cause) => failed(`cannot bundle the CLI: ${String(cause)}`),
  });

const build = Effect.fn("BuildCli.build")(function* (args: {
  readonly version: string;
  readonly outDir: string;
  readonly node: string;
}) {
  if (parseVersion(args.version) === undefined) {
    return yield* failed(
      `--version ${args.version} is not YYYY.M.BUILD or YYYY.M.BUILD-dev, without a v`,
    );
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* baseNode(args.node);
  const name = `alloco-${base.platform}-${base.arch}`;
  const work = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-build-cli-" });
  const main = path.join(work, "alloco.mjs");
  const config = path.join(work, "sea.json");
  const built = path.join(work, name);

  const versionSource = yield* stamped(args.version);
  yield* bundle(versionSource, main);
  const settings = yield* encodeJson({
    main,
    mainFormat: "module",
    output: built,
    disableExperimentalSEAWarning: true,
    execArgv: ["--disable-warning=ExperimentalWarning"],
    // `NODE_OPTIONS` is meant for the user's own node, not for the one inside alloco.
    execArgvExtension: "none",
  });
  yield* fs.writeFileString(config, settings);
  yield* output(args.node, ["--build-sea", config]);
  yield* fs.chmod(built, EXECUTABLE);

  const printed = yield* output(built, ["--version"]);
  if (printed.trim() !== `alloco v${args.version}`) {
    return yield* failed(`the built binary says "${printed.trim()}", not alloco v${args.version}`);
  }

  const binary = path.resolve(args.outDir, name);
  yield* fs.makeDirectory(path.dirname(binary), { recursive: true });
  yield* fs.copyFile(built, binary);
  const digest = yield* Effect.map(fs.readFile(binary), Crypto.sha256Hex);
  yield* fs.writeFileString(`${binary}.sha256`, `${digest}  ${name}\n`);
  yield* Console.log(`${binary} (node ${base.version}, sha256 ${digest})`);
}, Effect.scoped);

const command = Command.make(
  "pnpm build:cli",
  {
    version: Flag.String("version").pipe(
      Flag.withDescription("Version without a v (defaults to the Git checkout's version)"),
      Flag.withDefault(Effect.sync(() => readGitVersion({ release: false }))),
    ),
    outDir: Flag.String("out-dir").pipe(
      Flag.withDescription("Where the binary and checksum go"),
      Flag.withDefault("dist/cli"),
    ),
    node: Flag.String("node").pipe(
      Flag.withDescription("Official node to embed the CLI in (default: the one running this)"),
      Flag.withDefault(NodeProcess.execPath),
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
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
