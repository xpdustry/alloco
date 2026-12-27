/** bun run gen:machines [module export] [--dot] prints JSON or Graphviz DOT. */
import * as Machine from "@alloco/core/machines/Machine.ts";
import { Latch } from "@alloco/core/machines/TestMachines.ts";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const quote = (text: string) =>
  `"${text
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll(/\r\n?|\n/gu, "\\n")}"`;

export const dot = (machine: Machine.Untyped) => {
  const { id, version, initial, states, transitions } = Machine.describe(machine);
  const lines = [
    `digraph ${quote(id)} {`,
    "  rankdir=LR;",
    `  label=${quote(`${id} v${version}`)};`,
  ];
  for (const { name, kind, about } of states) {
    const shape = kind === "final" ? "doublecircle" : kind === "waits" ? "box" : "ellipse";
    const start = name === initial ? ", penwidth=3" : "";
    lines.push(`  ${quote(name)} [shape=${shape}, tooltip=${quote(about)}${start}];`);
  }
  for (const branch of transitions) {
    if (branch.kind === "impossible") continue;
    const label = branch.if === null ? branch.event : `${branch.event} [${branch.if}]`;
    const style = branch.kind === "stay" ? ", style=dashed" : "";
    lines.push(
      `  ${quote(branch.from)} -> ${quote(branch.to ?? branch.from)} [label=${quote(label)}${style}];`,
    );
  }
  return [...lines, "}"].join("\n");
};

const isMachine = (value: unknown): value is Machine.Untyped =>
  typeof value === "object" && value !== null && "table" in value && "plan" in value;

const main = Effect.gen(function* () {
  const args = process.argv.slice(2);
  const [file, name, extra] = args.filter((arg) => arg !== "--dot");
  let machine: Machine.Untyped = Latch;
  if (file !== undefined) {
    if (name === undefined || extra !== undefined)
      return yield* Effect.fail("Usage: bun run gen:machines [module export] [--dot]");
    const path = yield* Path.Path;
    const exports: Record<string, unknown> = yield* Effect.tryPromise({
      try: () => import(path.resolve(file)),
      catch: (cause) => `Could not import ${file}. ${String(cause)}`,
    });
    const found = exports[name];
    if (!isMachine(found))
      return yield* Effect.fail(`${file} does not export a machine named ${name}.`);
    machine = found;
  }
  const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
  yield* Console.log(
    args.includes("--dot")
      ? dot(machine)
      : yield* encode({ machines: [Machine.describe(machine)] }),
  );
});

if (import.meta.main) main.pipe(Effect.provide(BunPath.layer), BunRuntime.runMain);
