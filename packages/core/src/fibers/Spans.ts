/**
 * Where the spans of long-lived work go: out of the trace it happens to be set up in. `Background`
 * and `Loops` build on these.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";

import * as LockOrder from "#locks/LockOrder.ts";

/** Marks the link from a span that starts its own trace back to the span it was started under. */
export const STARTED_BY = "alloco.trace.started_by";

/** Whether `link` is one `apart` made, as opposed to one the code asked for. */
export const isStartedBy = (link: Tracer.SpanLink) => STARTED_BY in link.attributes;

const others = (links: ReadonlyArray<Tracer.SpanLink>) =>
  links.filter((link) => !isStartedBy(link));

/**
 * Runs `self` outside the span it is started under: the spans it makes start their own traces,
 * each linked to the span left, so what caused it stays one click away. For work that outlives or
 * repeats under what starts it. `Background` and `Loops` apply it to every fiber and loop they
 * start.
 *
 * The link is kept for every span `self` makes. Only a span that starts a trace needs it:
 * `TraceBudget` takes it off the others.
 */
export const apart = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.updateContext(self, (context: Context.Context<R>) => {
    const left = Context.getOption(context, Tracer.ParentSpan);
    if (Option.isNone(left)) return context;
    // The span is in no effect's requirements, so a context without it still has all of `R`.
    const kept = new Map(context.mapUnsafe);
    kept.delete(Tracer.ParentSpan.key);
    return Context.add(Context.makeUnsafe<R>(kept), References.TracerSpanLinks, [
      ...others(Context.get(context, References.TracerSpanLinks)),
      { span: left.value, attributes: { [STARTED_BY]: left.value.traceId } },
    ]);
  });

/**
 * As `apart`, and with nothing to link back to: for a fiber that outlives what started it, where a
 * link would point every trace it ever starts at a span long gone.
 */
export const detached = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  apart(Effect.updateService(self, References.TracerSpanLinks, others));

/**
 * Runs `self` in a span named `name` that starts its own trace, linked to the span it was started
 * under. For work that may outlast or repeat under what started it: an operation, or each command
 * of a session that stays open. Inside work running `apart`, the link goes to the span that work
 * left.
 */
export const ownTrace =
  (name: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Tracer.ParentSpan>> =>
    apart(Effect.withSpan(self, name));

/**
 * The services `R` from the current context, without the span it is captured under, the link to
 * the span that work running `apart` left, or the locks held there. Replaying a context captured
 * inside a span, such as a layer's `make`, would add every later use to that span's trace, long
 * after it ended. The only way to capture a context: lint refuses `Effect.context` elsewhere.
 */
export const services = <R>(): Effect.Effect<
  Context.Context<Exclude<Exclude<R, Tracer.ParentSpan>, LockOrder.Lifetime>>,
  never,
  R
> =>
  Effect.map(Effect.context<R>(), (context) =>
    LockOrder.forget(Context.omit(Tracer.ParentSpan, References.TracerSpanLinks)(context)),
  );
