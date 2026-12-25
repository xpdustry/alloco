/**
 * Seeds shipped `recipes/*.yaml` files on boot, and brings built-ins nobody edited up to them.
 * Logs and skips invalid files so bad recipes never block startup.
 */
import * as NodeURL from "node:url";

import type { Catalog } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import * as Parser from "#recipes/format/Parser.ts";
import { Recipes } from "#recipes/RecipeService.ts";

export const DEFAULT_DIR = NodeURL.fileURLToPath(new URL("../../../../recipes", import.meta.url));

const isYaml = (file: string) => file.endsWith(".yaml") || file.endsWith(".yml");

/** The recipes shipped in `dir` that parse, in file order. */
export const read = Effect.fn("BuiltinRecipes.read")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const logger = yield* Logger;
  if (!(yield* fs.exists(dir))) return [];
  const entries = yield* fs.readDirectory(dir);
  const files = Arr.sort(Arr.filter(entries, isYaml), Str.Order);
  const parsed = yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* (file) {
      const yaml = yield* fs.readFileString(path.join(dir, file));
      const result = Parser.parseNew(yaml);
      if (Result.isFailure(result)) {
        yield* logger.emit(
          "recipe.builtin.invalid",
          {
            file,
            issues: Arr.join(result.failure.issues, "; "),
          },
          "warn",
        );
        return [];
      }
      const { slug, name } = result.success.recipe;
      const builtin: Catalog.RecipeCreate = { slug, name, yaml };
      return [builtin];
    }),
    { concurrency: 1 },
  );
  return Arr.flatten(parsed);
});

export const seed = Effect.fn("BuiltinRecipes.seed")(function* (dir: string) {
  const recipes = yield* Recipes;
  const logger = yield* Logger;
  yield* read(dir).pipe(
    Effect.flatMap(recipes.seed),
    Effect.flatMap(({ added, updated }) =>
      Effect.andThen(
        added.length === 0
          ? Effect.void
          : logger.emit("recipe.builtin.seeded", { slugs: Arr.join(added, ", ") }),
        updated.length === 0
          ? Effect.void
          : logger.emit("recipe.builtin.updated", { slugs: Arr.join(updated, ", ") }),
      ),
    ),
    Effect.catch((error) =>
      logger.emit("recipe.builtin.failed", { error: String(error) }, "error"),
    ),
  );
});
