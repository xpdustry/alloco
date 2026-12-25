import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import { SHIPPED_SKILLS } from "@alloco/mcp/SkillFiles.ts";
import { parseVersion } from "@alloco/server/system/ReleaseVersion.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Bun from "bun";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const packages = NodeURL.fileURLToPath(new URL("../packages", import.meta.url));
const server = `${packages}/server`;
const worker = `${packages}/worker`;
const encodeJson = Schema.encodeExit(Schema.fromJsonString(Schema.Unknown));

export const ENTRYPOINTS = {
  boot: "app/Boot.mjs",
  cli: "app/Cli.mjs",
  worker: "worker/contained/Main.mjs",
} as const;

const inlineSkills: Bun.BunPlugin = {
  name: "inline-skills",
  setup(build) {
    build.onLoad({ filter: /[\\/]mcp[\\/]src[\\/]SkillFiles\.ts$/u }, () => {
      const encoded = encodeJson(SHIPPED_SKILLS);
      if (Exit.isFailure(encoded)) throw new Error(String(encoded.cause));
      return { contents: `export const SHIPPED_SKILLS = ${encoded.value};`, loader: "js" };
    });
  },
};

export const stampVersion = (version: string): Bun.BunPlugin => ({
  name: "stamp-version",
  setup(build) {
    build.onLoad({ filter: /[\\/]contract[\\/]src[\\/]Version\.ts$/u }, ({ path }) =>
      FileSystem.FileSystem.use((fs) => fs.readFileString(path)).pipe(
        Effect.map((source) => {
          const line = /^export const VERSION = ".*";$/mu;
          if (!line.test(source)) throw new Error(`Cannot find VERSION in ${path}`);
          return {
            contents: source.replace(line, `export const VERSION = "${version}";`),
            loader: "ts" as const,
          };
        }),
        Effect.provide(BunFileSystem.layer),
        Effect.runPromise,
      ),
    );
  },
});

const options = (version?: string) =>
  ({
    target: "bun",
    plugins: version === undefined ? [inlineSkills] : [inlineSkills, stampVersion(version)],
  }) satisfies Partial<Bun.BuildConfig>;

const shipped = {
  splitting: true,
  minify: { keepNames: true },
  sourcemap: "linked",
} satisfies Partial<Bun.BuildConfig>;

const CHUNKS = "chunks/[name]-[hash].mjs";

export const bundle = (outdir: string, version?: string) =>
  Promise.all([
    Bun.build({
      ...options(version),
      ...shipped,
      root: `${server}/src`,
      entrypoints: [`${server}/src/app/Boot.ts`, `${server}/src/app/Cli.ts`],
      outdir: `${server}/${outdir}`,
      naming: { entry: "[dir]/[name].mjs", chunk: CHUNKS },
    }),
    Bun.build({
      ...options(version),
      ...shipped,
      root: `${worker}/src`,
      entrypoints: [`${worker}/src/Main.ts`],
      outdir: `${server}/${outdir}`,
      naming: { entry: "worker/contained/[name].mjs", chunk: CHUNKS },
    }),
  ]);

export const compileCli = (version: string, outfile: string, arch: "arm64" | "x64") =>
  Bun.build({
    ...options(version),
    entrypoints: [`${server}/src/app/Cli.ts`],
    compile: {
      outfile,
      autoloadDotenv: false,
      autoloadBunfig: false,
      autoloadTsconfig: false,
      autoloadPackageJson: false,
      target: `bun-linux-${arch}`,
    },
    bytecode: true,
    format: "esm",
    minify: { syntax: true, whitespace: true, identifiers: true, keepNames: true },
  });

if (import.meta.main) {
  Effect.gen(function* () {
    if (NodeProcess.argv[2] === "--cli") {
      const outfile = NodeProcess.argv[3] ?? "alloco.mjs";
      yield* Effect.promise(() =>
        Bun.build({
          ...options(),
          entrypoints: [`${server}/src/app/Cli.ts`],
          outdir: ".",
          naming: outfile,
        }),
      );
      return;
    }
    const version = yield* Config.String("ALLOCO_VERSION").pipe(Config.withDefault("0.0.0"));
    if (parseVersion(version) === undefined)
      return yield* Effect.fail(`Invalid version ${version}`);
    yield* Effect.promise(() => bundle(NodeProcess.argv[2] ?? "dist", version));
  }).pipe(BunRuntime.runMain);
}
