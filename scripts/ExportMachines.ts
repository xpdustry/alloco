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

type Exportable = Machine.Untyped | Machine.Reconciliation;

const rulesDot = (machine: Machine.Reconciliation) => {
  const { id, rules } = Machine.describe(machine);
  const lines = [`digraph ${quote(id)} {`, '  label="First match wins";'];
  for (const { name, priority, fallback } of rules) {
    const label = quote(`${priority} ${name}${fallback ? " (fallback)" : ""}`);
    lines.push(`  r${priority} [label=${label}, shape=${fallback ? "box" : "diamond"}];`);
    if (!fallback) lines.push(`  r${priority} -> r${priority + 1} [label="no match"];`);
  }
  return [...lines, "}"].join("\n");
};

export const dot = (machine: Exportable) => {
  if ("rules" in machine) return rulesDot(machine);
  const description = Machine.describe(machine);
  const { id, initial, states, transitions } = description;
  const lines = [`digraph ${quote(id)} {`, "  rankdir=LR;", `  label=${quote(id)};`];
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

const isMachine = (value: unknown): value is Exportable =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "string" &&
  (("table" in value && "plan" in value) ||
    ("rules" in value &&
      Array.isArray(value.rules) &&
      value.rules.every((name: unknown) => typeof name === "string") &&
      "decide" in value &&
      typeof value.decide === "function"));

const main = Effect.gen(function* () {
  const args = process.argv.slice(2);
  const [file, name, extra] = args.filter((arg) => arg !== "--dot");
  let machine: Exportable = Latch;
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
