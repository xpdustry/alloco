import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { SHIPPED_SKILLS } from "@alloco/mcp/SkillFiles.ts";
import { parseVersion } from "@alloco/server/system/ReleaseVersion.ts";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Bun from "bun";
import { Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";

import { readGitVersion } from "./GitVersion.ts";

const ENTRY = NodeURL.fileURLToPath(new URL("../packages/server/src/app/Main.ts", import.meta.url));
const encodeJson = Schema.encodeExit(Schema.fromJsonString(Schema.Unknown));

const jsonOf = (value: unknown) => {
  const encoded = encodeJson(value);
  if (Exit.isFailure(encoded)) throw new Error(String(encoded.cause));
  return encoded.value;
};

const inlineSkills: Bun.BunPlugin = {
  name: "inline-skills",
  setup(build) {
    build.onLoad({ filter: /[\\/]mcp[\\/]src[\\/]SkillFiles\.ts$/u }, () => ({
      contents: `export const SHIPPED_SKILLS = ${jsonOf(SHIPPED_SKILLS)};`,
      loader: "js",
    }));
  },
};

/** Published binaries run on x64 CPUs without AVX2, as the node image always has. */
const TARGETS = {
  x64: "bun-linux-x64-baseline",
  arm64: "bun-linux-arm64",
} as const satisfies Record<string, Bun.Build.CompileTarget>;
type Arch = keyof typeof TARGETS;

/** Compiles `alloco` onto the published Bun for `arch`, or onto the Bun running this without one. */
export const compile = (version: string, outfile: string, arch?: Arch) =>
  Bun.build({
    target: "bun",
    entrypoints: [ENTRY],
    plugins: [inlineSkills],
    define: { ALLOCO_VERSION: jsonOf(version) },
    compile: {
      outfile,
      autoloadDotenv: false,
      autoloadBunfig: false,
      autoloadTsconfig: false,
      autoloadPackageJson: false,
      ...(arch === undefined ? {} : { target: TARGETS[arch] }),
    },
    bytecode: true,
    format: "esm",
    splitting: true,
    sourcemap: "linked",
    minify: { syntax: true, whitespace: true, identifiers: true, keepNames: true },
  });

class BuildFailed extends Schema.TaggedError<BuildFailed>()("BuildFailed", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const failed = (detail: string) => BuildFailed.make({ detail });

const verifyVersion = Effect.fn("Build.verifyVersion")(function* (binary: string, version: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const printed = yield* spawner.string(
    ChildProcess.make(binary, ["--version"], { stdin: "ignore", stderr: "inherit" }),
  );
  if (printed.trim() !== `alloco v${version}`) {
    return yield* failed(`The binary reported "${printed.trim()}". Expected alloco v${version}.`);
  }
});

/** What `flake.nix` builds, as a flake sees a revision but no tags: `0.0.0-dev-<rev>`. */
const NIX_VERSION = /^0\.0\.0-dev-(?:[0-9a-f]+|dirty)$/u;

const build = Effect.fn("Build.build")(function* (args: {
  readonly outDir: string;
  readonly arch: Option.Option<Arch>;
}) {
  const given = yield* Config.option(Config.NonEmptyString("ALLOCO_VERSION"));
  const version = Option.getOrElse(given, () => readGitVersion({ release: false }));
  if (parseVersion(version) === undefined && !NIX_VERSION.test(version)) {
    return yield* failed(
      `ALLOCO_VERSION ${version} is not YYYY.M.BUILD or YYYY.M.BUILD-dev, without a v`,
    );
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = `${NodeProcess.platform}-${NodeProcess.arch}`;
  const target = Option.match(args.arch, { onNone: () => host, onSome: (arch) => `linux-${arch}` });
  const name = `alloco-${target}`;
  const binary = path.resolve(args.outDir, name);
  yield* fs.makeDirectory(path.dirname(binary), { recursive: true });
  // A failed build must not leave a binary at the name that gets published.
  const work = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(binary),
    prefix: ".build-",
  });
  const built = path.join(work, name);
  yield* Effect.tryPromise({
    try: () => compile(version, built, Option.getOrUndefined(args.arch)),
    catch: (cause) => failed(`Cannot compile alloco. ${String(cause)}`),
  });
  if (target === host) yield* verifyVersion(built, version);
  yield* fs.rename(built, binary);
  const digest = yield* Effect.map(fs.readFile(binary), Crypto.sha256Hex);
  yield* fs.writeFileString(`${binary}.sha256`, `${digest}  ${name}\n`);
  yield* Console.log(`${binary} (sha256 ${digest})`);
}, Effect.scoped);

const command = Command.make(
  "bun run build:binary",
  {
    outDir: Flag.String("out-dir").pipe(
      Flag.withDescription("Where the binary and checksum go"),
      Flag.withDefault("dist"),
    ),
    arch: Flag.Literals("arch", ["x64", "arm64"]).pipe(
      Flag.withDescription("Linux architecture to publish for (default: this machine)"),
      Flag.optional,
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

if (import.meta.main) {
  Command.runWith(command, { version: "0.0.0" })(NodeProcess.argv.slice(2)).pipe(
    Effect.provide(BunServices.layer),
    BunRuntime.runMain,
  );
}
