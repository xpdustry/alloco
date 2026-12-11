/**
 * Bundles the node's three entrypoints (`Boot.ts`, `Cli.ts`, the contained worker's `Main.ts`) into
 * self-contained ESM for alloco's image, so production loads a few large modules instead of
 * thousands of `.ts` files through Node's type stripper, and needs no `node_modules`.
 *
 * Usage: node packages/server/src/app/Bundle.ts [outdir, relative to packages/server; dist]
 */
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import * as Esbuild from "esbuild";

const SERVER = NodeURL.fileURLToPath(new URL("../..", import.meta.url));

/** Where each entrypoint lands under the output directory. */
export const ENTRYPOINTS = {
  boot: "app/Boot.mjs",
  cli: "app/Cli.mjs",
  worker: "worker/contained/Main.mjs",
} as const;

export const bundle = (outdir: string) =>
  Esbuild.build({
    absWorkingDir: SERVER,
    entryPoints: ["src/app/Boot.ts", "src/app/Cli.ts", "src/worker/contained/Main.ts"],
    outbase: "src",
    outdir,
    bundle: true,
    splitting: true,
    platform: "node",
    format: "esm",
    target: "node26",
    // ESM builds first: jsonc-parser's UMD `main` hides its `require`s from esbuild.
    mainFields: ["module", "main"],
    outExtension: { ".js": ".mjs" },
    // Chunks sit as deep as `app/`, so `import.meta.url`-relative defaults (the panel's `dist`,
    // built-in recipes) resolve from a chunk as they do from `src/app/`.
    chunkNames: "chunks/[name]-[hash]",
    // Bundled CommonJS dependencies still `require` Node builtins at runtime.
    banner: {
      js: 'import { createRequire as __allocoRequire } from "node:module"; const require = __allocoRequire(import.meta.url);',
    },
    // Unminified with original names, so stack traces read without source maps: loading them
    // (`--enable-source-maps`) costs ~85 MiB of heap, so they ship only for opting in to debug.
    keepNames: true,
    sourcemap: "linked",
    legalComments: "none",
    logLevel: "warning",
    // alloco talks HTTP through `node:http`; Effect's lazily loaded undici client stays out of the
    // bundle, so using it fails loudly in the image, which has no `node_modules`.
    external: ["undici"],
  });

if (import.meta.main) await bundle(NodeProcess.argv[2] ?? "dist");
