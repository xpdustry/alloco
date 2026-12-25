import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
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
    return yield* Effect.fail(`${TARGET} is out of date; run \`bun run gen:api\`.`);
  }
});

main.pipe(Effect.provide(BunFileSystem.layer), BunRuntime.runMain);
