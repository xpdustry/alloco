import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import type * as LogLevel from "effect/LogLevel";
import type * as Redacted from "effect/Redacted";
import * as References from "effect/References";

import * as LiveLevel from "./LiveLevel.ts";

type FieldValue = string | number | boolean | null | Redacted.Redacted<unknown>;
type Fields = Readonly<Record<string, FieldValue>>;

const LOGS = {
  trace: Effect.logTrace,
  debug: Effect.logDebug,
  info: Effect.logInfo,
  warn: Effect.logWarning,
  error: Effect.logError,
};

export type Level = keyof typeof LOGS;

export const logAt = (level: Level, event: string): Effect.Effect<void> => LOGS[level](event);

interface Shape {
  readonly emit: (event: string, fields: Fields, level?: Level) => Effect.Effect<void>;
}

export class Logger extends Context.Service<Logger, Shape>()("alloco/observability/Logger") {}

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

const service = Layer.succeed(Logger, {
  emit: (event, fields, level = "info") => logAt(level, event).pipe(Effect.annotateLogs(fields)),
});

export const layer = Layer.merge(service, EffectLogger.layer([json]));

/**
 * Prints every line and gives it to `keep`, for `alloco recover logs`, at the level `LiveLevel`
 * says. A printed line must also be as severe as `stdoutLevel`: a container's output is stored too.
 */
export const liveKeepingLayer = (
  keep: (line: string, at: number) => void,
  { stdoutLevel = "Trace" }: { readonly stdoutLevel?: LogLevel.LogLevel } = {},
) =>
  Layer.unwrap(
    LiveLevel.LiveLevel.useSync(({ get }) => {
      const kept = EffectLogger.make((options) => keep(line.log(options), options.date.getTime()));
      return Layer.mergeAll(
        service,
        EffectLogger.layer([
          LiveLevel.gated(
            LiveLevel.gated(json, () => stdoutLevel),
            get,
          ),
          LiveLevel.gated(kept, get),
        ]),
        Layer.succeed(References.MinimumLogLevel, "Trace"),
      );
    }),
  ).pipe(Layer.provideMerge(LiveLevel.layer));

export const silent = Layer.succeed(Logger, { emit: () => Effect.void });
