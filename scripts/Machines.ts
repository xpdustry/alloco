/**
 * Every machine of the repository, with what its table is checked with and the world it is run
 * in. `Machines.test.ts` checks and explores each one, `bun run gen:machines` writes them to
 * `machines.json`, and both refuse a machine of a `*Machine.ts` file that is not in this list.
 */
import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as TestPlanner from "@alloco/core/machines/TestPlanner.ts";
import * as TestUpdaterMachine from "@alloco/server/system/TestUpdaterMachine.ts";
import { Updater } from "@alloco/server/system/UpdaterMachine.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

interface Entry {
  readonly machine: Machine.Untyped;
  /** What is wrong with its table, and which facts hold in each state. */
  readonly table: ReturnType<typeof TestPlanner.check>;
  /** Runs its real driver and handlers against its world, and counts the schedules. */
  readonly world: Effect.Effect<number>;
}

export const machines: ReadonlyArray<Entry> = [
  {
    machine: Updater,
    table: TestPlanner.check(Updater, {
      initial: TestUpdaterMachine.initial,
      events: TestUpdaterMachine.events,
    }),
    world: TestUpdaterMachine.explore(TestUpdaterMachine.sound, 1),
  },
];

const MODULE = /Machine\.ts$/u;

const isMachine = (value: unknown): value is Machine.Untyped =>
  typeof value === "object" && value !== null && "table" in value && "plan" in value;

/** The machines that the `*Machine.ts` files of the packages export, with their file. */
const defined = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "..");
  const found: Array<{ readonly file: string; readonly machine: Machine.Untyped }> = [];
  for (const name of yield* fs.readDirectory(path.join(root, "packages"))) {
    const src = path.join("packages", name, "src");
    const exists = yield* fs.exists(path.join(root, src));
    if (!exists) continue;
    const files = yield* fs.readDirectory(path.join(root, src), { recursive: true });
    const modules = files.filter(
      (file) => MODULE.test(file) && path.basename(file) !== "Machine.ts",
    );
    for (const file of modules.toSorted()) {
      const exported: Record<string, unknown> = yield* Effect.promise(
        () => import(path.join(root, src, file)),
      );
      for (const machine of Object.values(exported).filter(isMachine)) {
        found.push({ file: path.join(src, file), machine });
      }
    }
  }
  return found;
});

/** Each machine that is defined, with its entry. Fails for one that has none. */
export const listed = Effect.gen(function* () {
  const found = yield* defined;
  const missing = found.filter(
    ({ machine }) => !machines.some((entry) => entry.machine === machine),
  );
  if (missing.length > 0 || found.length === 0) {
    const names = missing.map(({ machine, file }) => `${machine.id} of ${file}`).join(", ");
    return yield* Effect.fail(
      found.length === 0
        ? "No *Machine.ts file exports a machine. The search for them is broken."
        : `Add to scripts/Machines.ts: ${names}. A machine ships with its table checked and its world explored.`,
    );
  }
  return machines.flatMap((entry) =>
    found
      .filter(({ machine }) => machine === entry.machine)
      .map(({ file }) => ({ ...entry, file })),
  );
});
