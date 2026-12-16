import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Str from "effect/String";

type FieldValue = string | number | boolean | null | Redacted.Redacted<unknown>;
type Fields = Readonly<Record<string, FieldValue>>;

export type Level = "trace" | "debug" | "info" | "warn" | "error";

interface Shape {
  readonly emit: (event: string, fields: Fields, level?: Level) => Effect.Effect<void>;
}

export class Logger extends Context.Service<Logger, Shape>()("alloco/observability/Logger") {}

const MINIMUM_LEVELS = {
  trace: "Trace",
  debug: "Debug",
  info: "Info",
  warn: "Warn",
  warning: "Warn",
  error: "Error",
  fatal: "Fatal",
  none: "None",
} as const satisfies Readonly<Record<string, LogLevel.LogLevel>>;

const isMinimumLevel = (text: string): text is keyof typeof MINIMUM_LEVELS =>
  Object.hasOwn(MINIMUM_LEVELS, text);

export const parseMinimumLevel = (text: string): Result.Result<LogLevel.LogLevel, string> => {
  const normalized = Str.toLowerCase(Str.trim(text));
  return isMinimumLevel(normalized)
    ? Result.succeed(MINIMUM_LEVELS[normalized])
    : Result.fail("expected one of trace, debug, info, warn, error, fatal, none");
};

export const minimumLevelConfig = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Config.mapEffect((found) =>
      Option.match(found, {
        onNone: () => Effect.succeed<LogLevel.LogLevel>("Info"),
        onSome: (text) =>
          parseMinimumLevel(text).pipe(
            Result.match({
              onFailure: (reason) =>
                Effect.fail(
                  new Config.ConfigError(
                    new ConfigProvider.SourceError({ message: `${name}: ${reason}` }),
                  ),
                ),
              onSuccess: Effect.succeed,
            }),
          ),
      }),
    ),
  );

export const logAt = (level: Level, event: string): Effect.Effect<void> => {
  switch (level) {
    case "trace":
      return Effect.logTrace(event);
    case "debug":
      return Effect.logDebug(event);
    case "info":
      return Effect.logInfo(event);
    case "warn":
      return Effect.logWarning(event);
    case "error":
      return Effect.logError(event);
  }
};

const make = Effect.succeed(
  Logger.of({
    emit: (event, fields, level = "info") => logAt(level, event).pipe(Effect.annotateLogs(fields)),
  }),
);

const isError = (value: unknown): value is Error => value instanceof Error;

/** Moves `Error` values from the log message into `cause` so `formatJson` emits their stacks and nested causes instead of plain fields. */
const line = EffectLogger.make((options) => {
  const parts: ReadonlyArray<unknown> = Array.isArray(options.message)
    ? options.message
    : [options.message];
  const errors = Arr.filter(parts, isError);
  if (errors.length === 0) return EffectLogger.formatJson.log(options);
  return EffectLogger.formatJson.log({
    ...options,
    message: Arr.filter(parts, (part) => !isError(part)),
    cause: Arr.reduce(errors, options.cause, (cause, error) =>
      Cause.combine(cause, Cause.die(error)),
    ),
  });
});

export const json = EffectLogger.withConsoleLog(line);

const service = Layer.effect(Logger, make);

export const layer = Layer.merge(service, EffectLogger.layer([json]));

/** For a command whose stdout holds its result alone. */
export const stderrLayer = Layer.merge(
  service,
  EffectLogger.layer([EffectLogger.withConsoleError(line)]),
);

/** Writes every log line to both stdout and `keep` (used by `host/LogFile.ts` so `alloco recover logs` works independently of Docker). */
export const keepingLayer = (keep: (line: string, at: number) => void) => {
  const kept = EffectLogger.make((options) => keep(line.log(options), options.date.getTime()));
  return Layer.merge(service, EffectLogger.layer([json, kept]));
};

/**
 * The node's minimum log level, which changes while it runs. Effect checks `MinimumLogLevel` once
 * per fiber, so the live layer lets every line through there and its loggers read this instead.
 */
export class LiveLevel extends Context.Service<
  LiveLevel,
  {
    readonly get: () => LogLevel.LogLevel;
    readonly set: (level: LogLevel.LogLevel) => Effect.Effect<void>;
  }
>()("alloco/observability/LiveLevel") {}

/** `logger`, dropping every line less severe than `level()` reads at the time. */
export const gated = <Message, Output>(
  logger: EffectLogger.Logger<Message, Output>,
  level: () => LogLevel.LogLevel,
) =>
  EffectLogger.make<Message, Output | undefined>((options) =>
    LogLevel.isGreaterThanOrEqualTo(options.logLevel, level()) ? logger.log(options) : undefined,
  );

/** Gates every logger already installed, such as an exporter's, by `level()`. */
export const gateAll = (level: () => LogLevel.LogLevel) =>
  Layer.effect(
    EffectLogger.CurrentLoggers,
    Effect.map(Effect.service(EffectLogger.CurrentLoggers), (loggers) => {
      const all: ReadonlySet<EffectLogger.Logger<unknown, unknown>> = new Set(
        Arr.map([...loggers], (logger) => gated(logger, level)),
      );
      return all;
    }),
  );

/** `keepingLayer`, at a minimum level `LiveLevel` changes while the node runs. */
export const liveKeepingLayer = (
  keep: (line: string, at: number) => void,
  initial: LogLevel.LogLevel,
) =>
  Layer.unwrap(
    Effect.sync(() => {
      let current = initial;
      const level = LiveLevel.of({
        get: () => current,
        set: (next) =>
          Effect.sync(() => {
            current = next;
          }),
      });
      const kept = EffectLogger.make((options) => keep(line.log(options), options.date.getTime()));
      return Layer.mergeAll(
        service,
        EffectLogger.layer([gated(json, level.get), gated(kept, level.get)]),
        Layer.succeed(LiveLevel, level),
        Layer.succeed(References.MinimumLogLevel, "Trace"),
      );
    }),
  );

export const silent = Layer.succeed(Logger, Logger.of({ emit: () => Effect.void }));
