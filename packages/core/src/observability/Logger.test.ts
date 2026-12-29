import { assert, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as EffectLogger from "effect/Logger";
import * as Schema from "effect/Schema";

import * as LiveLevel from "./LiveLevel.ts";
import * as Logger from "./Logger.ts";
import { json } from "./Logger.ts";

const decodeLine = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      message: Schema.Unknown,
      level: Schema.String,
      cause: Schema.optional(Schema.String),
    }),
  ),
);

/** What `json` prints for `log`, one parsed line each. */
const printed = Effect.fn("printed")(function* (log: Effect.Effect<void>) {
  const lines: Array<string> = [];
  yield* log.pipe(
    Effect.provide(EffectLogger.layer([json])),
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => {
        lines.push(args.map(String).join(" "));
      },
    }),
  );
  return yield* Effect.forEach(lines, (line) => decodeLine(line), { concurrency: 1 });
});

it.effect("prints an error logged as a message with its stack and every cause beneath it", () =>
  Effect.gen(function* () {
    const root = new Error("disk image is malformed");
    const wrapped = new Error("open failed", { cause: root });
    const [line] = yield* printed(Effect.logError("store open failed", wrapped));
    assert.deepInclude(line, { message: "store open failed", level: "ERROR" });
    const cause = line?.cause ?? "";
    assert.include(cause, "Error: open failed");
    assert.include(cause, "[cause]: Error: disk image is malformed");
    assert.include(cause, "Logger.test.ts");
  }),
);

it.effect("prints only warnings and errors in a container, and keeps every line", () =>
  Effect.gen(function* () {
    const kept: Array<string> = [];
    const printed: Array<string> = [];
    const logs = Logger.Logger.use(({ emit }) =>
      Effect.andThen(emit("one.info", {}), emit("one.warn", { operationId: "op_1" }, "warn")),
    );
    yield* logs.pipe(
      Effect.provide(Logger.liveKeepingLayer((line) => kept.push(line), { stdoutLevel: "Warn" })),
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (line: string) => printed.push(line),
      }),
    );
    assert.strictEqual(kept.length, 2);
    assert.include(kept[1], '"operationId":"op_1"');
    assert.deepStrictEqual(printed, kept.slice(1));
  }),
);

it.effect("keeps lines at the level the node settings set last, changed while it runs", () =>
  Effect.gen(function* () {
    const kept: Array<string> = [];
    const logs = Effect.gen(function* () {
      const level = yield* LiveLevel.LiveLevel;
      yield* Effect.logDebug("quiet.debug");
      yield* Effect.logInfo("loud.info");
      yield* level.set("Debug");
      yield* Effect.logDebug("now.debug");
      yield* level.set("Error");
      yield* Effect.logWarning("quiet.warn");
      yield* Effect.logError("loud.error");
    });
    yield* logs.pipe(
      Effect.provide(Logger.liveKeepingLayer((line) => kept.push(line))),
      Effect.provideService(Console.Console, { ...globalThis.console, log: () => {} }),
    );
    const messages = yield* Effect.forEach(kept, (line) => decodeLine(line), { concurrency: 1 });
    assert.deepStrictEqual(
      messages.map((line) => line.message),
      ["loud.info", "now.debug", "loud.error"],
    );
  }),
);
