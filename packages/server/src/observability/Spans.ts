/** Helpers that keep long-lived work out of the trace it happens to be set up in. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

/**
 * The services `R` from the current context, without the span it is captured under. Replaying a
 * context captured inside a span, such as a layer's `make`, would add every later use to that
 * span's trace, long after it ended.
 */
export const services = <R>(): Effect.Effect<
  Context.Context<Exclude<R, Tracer.ParentSpan>>,
  never,
  R
> => Effect.map(Effect.context<R>(), Context.omit(Tracer.ParentSpan));

/** Marks the link from a span that starts its own trace back to the span it was started under. */
export const STARTED_BY = "alloco.trace.started_by";

/**
 * Runs `self` in a span named `name` that starts its own trace, linked to the span it was started
 * under, so what caused it stays one click away. For work that may outlast or repeat under what
 * started it: an operation, or each command of a session that stays open.
 */
export const ownTrace =
  (name: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Tracer.ParentSpan>> =>
    Effect.flatMap(Effect.option(Effect.currentParentSpan), (cause) =>
      Effect.withSpan(self, name, {
        root: true,
        links: Option.match(cause, {
          onNone: () => [],
          onSome: (span) => [{ span, attributes: { [STARTED_BY]: span.traceId } }],
        }),
      }),
    );
