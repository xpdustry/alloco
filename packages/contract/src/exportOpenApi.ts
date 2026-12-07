/** CLI for `pnpm gen:api`: writes or `--check`s the `/v1` OpenAPI 3.1 document. */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { OpenApi } from "effect/http-api";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Api } from "./Api.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const target = Option.getOrElse(
    Arr.findFirst(args, (arg) => arg !== "--check"),
    () => "openapi.json",
  );
  const expected = `${yield* encodeJson(OpenApi.fromApi(Api))}\n`;
  if (check) {
    const actual = yield* fs.readFileString(target).pipe(Effect.orElseSucceed(() => ""));
    if (actual !== expected) {
      return yield* Effect.fail(`${target} is out of date; run \`pnpm gen:api\`.`);
    }
    return;
  }
  yield* fs.writeFileString(target, expected);
});

main.pipe(Effect.provide(NodeFileSystem.layer), NodeRuntime.runMain);
