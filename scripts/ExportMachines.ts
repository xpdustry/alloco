/**
 * Writes every machine of the repository to `machines.json`, as data a tool can draw: its states,
 * questions, signals, facts and what every event does in every state. The machines are those of
 * `Machines.ts`.
 */
import * as Machine from "@alloco/core/machines/Machine.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as Machines from "./Machines.ts";

const TARGET = "machines.json";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const listed = yield* Machines.listed;
  const machines = yield* Effect.forEach(
    listed,
    Effect.fnUntraced(function* ({ machine, file, table }) {
      const described = Machine.describe(machine);
      const { holds } = yield* table;
      return {
        file,
        ...described,
        /** `holds`: the facts that are true in every value of the state that its table reaches. */
        states: described.states.map((state) => ({ ...state, holds: holds[state.name] ?? [] })),
      };
    }),
    { concurrency: 1 },
  );
  const expected = `${yield* encodeJson({ machines })}\n`;
  if (!process.argv.includes("--check")) return yield* fs.writeFileString(TARGET, expected);
  const actual = yield* fs.readFileString(TARGET).pipe(Effect.orElseSucceed(() => ""));
  if (actual !== expected) {
    return yield* Effect.fail(`${TARGET} is out of date; run \`bun run gen:machines\`.`);
  }
});

main.pipe(Effect.provide([BunFileSystem.layer, BunPath.layer]), BunRuntime.runMain);
