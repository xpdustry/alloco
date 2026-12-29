/**
 * The node's minimum log level, which changes while it runs. Effect reads `MinimumLogLevel` once
 * per fiber, so the node lets every line through there and gates its loggers by this instead.
 */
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
    EffectLogger.CurrentLoggers.use((loggers) =>
      Effect.succeed(new Set(Array.from(loggers, (logger) => gated(logger, level)))),
    ),
  );

/** `info` until the node settings open and set theirs. */
export class LiveLevel extends Context.Service<LiveLevel>()("alloco/observability/LiveLevel", {
  make: Effect.sync(() => {
    let current: LogLevel.LogLevel = "Info";
    return {
      get: () => current,
      set: (next: LogLevel.LogLevel) =>
        Effect.sync(() => {
          current = next;
        }),
    };
  }),
}) {}

export const layer = Layer.effect(LiveLevel, LiveLevel.make);
