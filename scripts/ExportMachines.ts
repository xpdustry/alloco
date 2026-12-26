/**
 * Writes every machine of the repository to `machines.json`, as data a tool can draw: its states,
 * questions, signals, facts and what every event does in every state. The machines are those of
 * `Machines.ts`. Refuses new states or fields under a version that is in the file already.
 */
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Machine from "@alloco/core/machines/Machine.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Machines from "./Machines.ts";

const TARGET = "machines.json";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** `value` without its descriptions and titles: words that change nothing of what is stored. */
const bare = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(bare);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key, of]) => !((key === "description" || key === "title") && typeof of === "string"),
      )
      .map(([key, of]) => [key, bare(of)]),
  );
};

/** Whether `node` has a check that its JSON schema does not show, so that its shape cannot either. */
const hasHiddenCheck = (node: unknown, seen = new Set<unknown>()): boolean => {
  if (!isObject(node) || seen.has(node)) return false;
  seen.add(node);
  const checks = Array.isArray(node["checks"]) ? node["checks"] : [];
  return (
    checks.some((check: unknown) => {
      const notes = isObject(check) ? check["annotations"] : undefined;
      return !isObject(notes) || !("toJsonSchema" in notes);
    }) ||
    Object.entries(node).some(([key, of]) => key !== "annotations" && hasHiddenCheck(of, seen))
  );
};

/** What a stored state may hold, as a short name of its JSON schema. */
const shapeOf = Effect.fnUntraced(function* (name: string, data: Schema.Struct.Fields) {
  const schema = Schema.TaggedStruct(name, data);
  if (hasHiddenCheck(schema.ast)) {
    return yield* Effect.fail(
      `The state ${name} has a field with a check that its JSON schema does not show. Nothing would tell when that check changes: use one of Schema's own.`,
    );
  }
  const text = yield* encodeJson(bare(Schema.toJsonSchemaDocument(schema)));
  return Crypto.sha256Hex(text).slice(0, 12);
});

const Known = Schema.fromJsonString(
  Schema.Struct({
    machines: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        version: Schema.Int,
        states: Schema.Array(Schema.Struct({ name: Schema.String, shape: Schema.String })),
      }),
    ),
  }),
);
const decodeKnown = Schema.decodeUnknownOption(Known);
type Known = (typeof Known.Type)["machines"][number];

/** The states of `now` that are not as the file has them, for the same version. */
const changed = (before: ReadonlyArray<Known>, now: Known) => {
  const known = before.find(({ id, version }) => id === now.id && version === now.version);
  if (known === undefined) return [];
  const shapes = (machine: Known) =>
    new Map(machine.states.map(({ name, shape }) => [name, shape]));
  const [old, current] = [shapes(known), shapes(now)];
  return [...new Set([...old.keys(), ...current.keys()])].filter(
    (name) => old.get(name) !== current.get(name),
  );
};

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
        states: yield* Effect.forEach(
          described.states,
          (state) =>
            Effect.map(
              shapeOf(state.name, machine.table.states[state.name]?.data ?? {}),
              (shape) => ({
                ...state,
                shape,
                holds: holds[state.name] ?? [],
              }),
            ),
          { concurrency: 1 },
        ),
      };
    }),
    { concurrency: 1 },
  );
  const expected = `${yield* encodeJson({ machines })}\n`;
  const actual = yield* fs.readFileString(TARGET).pipe(Effect.orElseSucceed(() => ""));
  const before = Option.match(decodeKnown(actual), {
    onNone: () => [],
    onSome: (file) => file.machines,
  });
  for (const machine of machines) {
    const states = changed(before, machine);
    if (states.length === 0) continue;
    return yield* Effect.fail(
      `${machine.id} stores ${states.join(", ")} in another way, still as version ${machine.version}. Raise its version, add the step from ${machine.version} to \`upgrades\`, and a golden record of the new one. If no release has written version ${machine.version} yet, delete ${TARGET} and run this again.`,
    );
  }
  if (!process.argv.includes("--check")) return yield* fs.writeFileString(TARGET, expected);
  if (actual !== expected) {
    return yield* Effect.fail(`${TARGET} is out of date; run \`bun run gen:machines\`.`);
  }
});

main.pipe(Effect.provide([BunFileSystem.layer, BunPath.layer]), BunRuntime.runMain);
