import { defineConfig, mergeConfig } from "vitest/config";

import base from "./vitest.config.ts";

/**
 * For `pnpm mutate`. ox-mutator finds which tests reach a mutant through a setup file that runs
 * once per worker when the tool is installed, and the suite shares one worker between test files:
 * every file after the first would report no coverage. A worker of its own per file costs speed
 * and gives the right answer.
 */
export default defineConfig((env) => mergeConfig(base(env), { test: { isolate: true } }));
