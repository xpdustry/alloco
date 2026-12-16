/**
 * The node's minimum log level, which changes while it runs. Effect checks `MinimumLogLevel` once
 * per fiber, so the node lets every line through there and gates its loggers by this instead.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as LogLevel from "effect/LogLevel";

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

interface Shape {
  readonly get: () => LogLevel.LogLevel;
  readonly set: (level: LogLevel.LogLevel) => Effect.Effect<void>;
}

export class LiveLevel extends Context.Service<LiveLevel, Shape>()(
  "alloco/observability/LiveLevel",
) {}

/** `info` until the node settings open and set theirs. */
const make = Effect.sync(() => {
  let current: LogLevel.LogLevel = "Info";
  return LiveLevel.of({
    get: () => current,
    set: (next) =>
      Effect.sync(() => {
        current = next;
      }),
  });
});

export const layer = Layer.effect(LiveLevel, make);
