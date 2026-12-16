/**
 * CLI for `pnpm gen:api`: writes or `--check`s the `/v1` OpenAPI 3.1 document, and beside it
 * `recipe.schema.json`, the recipe format as JSON Schema for the panel's editor: the panel stays
 * free of the Effect runtime, and the node's exact checks answer at `POST /v1/recipe-checks`.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { OpenApi } from "effect/http-api";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { Api } from "./Api.ts";
import { jsonSchema } from "./RecipeFormat.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const target = Option.getOrElse(
    Arr.findFirst(args, (arg) => arg !== "--check"),
    () => "openapi.json",
  );
  const documents = [
    [target, OpenApi.fromApi(Api)],
    [path.join(path.dirname(target), "recipe.schema.json"), jsonSchema()],
  ] as const;
  for (const [file, document] of documents) {
    const expected = `${yield* encodeJson(document)}\n`;
    if (!check) {
      yield* fs.writeFileString(file, expected);
      continue;
    }
    const actual = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    if (actual !== expected) {
      return yield* Effect.fail(`${file} is out of date; run \`pnpm gen:api\`.`);
    }
  }
});

main.pipe(Effect.provide([NodeFileSystem.layer, Path.layer]), NodeRuntime.runMain);
