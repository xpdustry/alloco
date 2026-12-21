/**
 * CLI for `pnpm gen:api`: writes or `--check`s `recipe.schema.json`, the recipe format as JSON
 * Schema for the panel's editor: the panel stays free of the Effect runtime, and the node's exact
 * checks answer at `POST /v1/recipe-checks`.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { jsonSchema } from "./RecipeFormat.ts";

const TARGET = "recipe.schema.json";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const expected = `${yield* encodeJson(jsonSchema())}\n`;
  if (!process.argv.includes("--check")) return yield* fs.writeFileString(TARGET, expected);
  const actual = yield* fs.readFileString(TARGET).pipe(Effect.orElseSucceed(() => ""));
  if (actual !== expected) {
    return yield* Effect.fail(`${TARGET} is out of date; run \`pnpm gen:api\`.`);
  }
});

main.pipe(Effect.provide(NodeFileSystem.layer), NodeRuntime.runMain);
