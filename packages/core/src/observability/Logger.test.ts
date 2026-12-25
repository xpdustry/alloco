import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as EffectLogger from "effect/Logger";
import * as References from "effect/References";
import * as Result from "effect/Result";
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

it.effect("hands every line it prints to the node's own log, the same JSON", () =>
  Effect.gen(function* () {
    const printedLines: Array<string> = [];
    const kept: Array<readonly [string, number]> = [];
    yield* Effect.logWarning("operation.failed").pipe(
      Effect.annotateLogs({ operationId: "op_1" }),
      Effect.provide(Logger.keepingLayer((line, at) => kept.push([line, at]))),
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (...args: ReadonlyArray<unknown>) => {
          printedLines.push(args.map(String).join(" "));
        },
      }),
    );
    assert.strictEqual(printedLines.length, 1);
    assert.deepStrictEqual(
      kept.map(([line]) => line),
      printedLines,
    );
    assert.include(kept[0]?.[0], '"operationId":"op_1"');
    const [parsed] = yield* Effect.forEach(printedLines, (line) => decodeLine(line), {
      concurrency: 1,
    });
    assert.strictEqual(parsed?.level, "WARN");
  }),
);

it.effect("emits structured events at trace, debug, info, warn, and error levels", () =>
  Effect.gen(function* () {
    const kept: Array<string> = [];
    yield* Effect.gen(function* () {
      const logger = yield* Logger.Logger;
      yield* logger.emit("ev.trace", {}, "trace");
      yield* logger.emit("ev.debug", {}, "debug");
      yield* logger.emit("ev.info", {});
      yield* logger.emit("ev.warn", {}, "warn");
      yield* logger.emit("ev.error", {}, "error");
    }).pipe(
      Effect.provide(Logger.keepingLayer((line) => kept.push(line))),
      Effect.provideService(References.MinimumLogLevel, "Trace"),
      Effect.provideService(Console.Console, { ...globalThis.console, log: () => undefined }),
    );
    const decoded = yield* Effect.forEach(kept, (line) => decodeLine(line), { concurrency: 1 });
    assert.deepStrictEqual(
      decoded.map((entry) => [entry.message, entry.level]),
      [
        ["ev.trace", "TRACE"],
        ["ev.debug", "DEBUG"],
        ["ev.info", "INFO"],
        ["ev.warn", "WARN"],
        ["ev.error", "ERROR"],
      ],
    );
  }),
);

it.effect("parses ALLOCO_LOG_LEVEL with Info default and rejects invalid values", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(Logger.parseMinimumLevel("DEBUG"), Result.succeed("Debug"));
    assert.deepStrictEqual(Logger.parseMinimumLevel(" trace "), Result.succeed("Trace"));
    assert.deepStrictEqual(Logger.parseMinimumLevel("warning"), Result.succeed("Warn"));
    assert.isTrue(Result.isFailure(Logger.parseMinimumLevel("verbose")));

    const fallback = yield* Logger.minimumLevelConfig("ALLOCO_LOG_LEVEL").pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
    );
    assert.strictEqual(fallback, "Info");

    const configured = yield* Logger.minimumLevelConfig("ALLOCO_LOG_LEVEL").pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ALLOCO_LOG_LEVEL: "debug" } })),
      ),
    );
    assert.strictEqual(configured, "Debug");

    const bad = yield* Effect.exit(
      Logger.minimumLevelConfig("ALLOCO_LOG_LEVEL").pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ALLOCO_LOG_LEVEL: "loud" } })),
        ),
      ),
    );
    assert.strictEqual(bad._tag, "Failure");
  }),
);

it.effect("prints only warnings and errors in a container, and keeps every line", () =>
  Effect.gen(function* () {
    const kept: Array<string> = [];
    const printed: Array<string> = [];
    yield* Effect.andThen(Effect.logInfo("one.info"), Effect.logWarning("one.warn")).pipe(
      Effect.provide(Logger.liveKeepingLayer((line) => kept.push(line), { stdoutLevel: "Warn" })),
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (line: string) => printed.push(line),
      }),
    );
    assert.strictEqual(kept.length, 2);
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
