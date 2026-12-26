/**
 * Writes every machine of the repository to `machines.json`, as data a tool can draw: its states,
 * questions, signals, facts and what every event does in every state. A machine is an export of a
 * file named `*Machine.ts`.
 */
import * as Machine from "@alloco/core/machines/Machine.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const TARGET = "machines.json";
const MODULE = /Machine\.ts$/u;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const isMachine = (value: unknown): value is Machine.Untyped =>
  typeof value === "object" && value !== null && "table" in value && "compiled" in value;

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const machines: Array<ReturnType<typeof Machine.describe> & { readonly file: string }> = [];
  for (const name of yield* fs.readDirectory("packages")) {
    const src = path.join("packages", name, "src");
    if (!(yield* fs.exists(src))) continue;
    const files = (yield* fs.readDirectory(src, { recursive: true })).filter(
      (file) => MODULE.test(file) && path.basename(file) !== "Machine.ts",
    );
    for (const file of files.toSorted()) {
      const exported: Record<string, unknown> = yield* Effect.promise(
        () => import(path.resolve(src, file)),
      );
      for (const value of Object.values(exported)) {
        if (isMachine(value))
          machines.push({ file: path.join(src, file), ...Machine.describe(value) });
      }
    }
  }
  const expected = `${yield* encodeJson({ machines })}\n`;
  if (!process.argv.includes("--check")) return yield* fs.writeFileString(TARGET, expected);
  const actual = yield* fs.readFileString(TARGET).pipe(Effect.orElseSucceed(() => ""));
  if (actual !== expected) {
    return yield* Effect.fail(`${TARGET} is out of date; run \`bun run gen:machines\`.`);
  }
});

main.pipe(Effect.provide([BunFileSystem.layer, BunPath.layer]), BunRuntime.runMain);
