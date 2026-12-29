/** Where the spans of long-lived work go: out of the trace it happens to be set up in. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";

import * as LockOrder from "#locks/LockOrder.ts";

/** Marks the link from a span that starts its own trace back to the span it was started under. */
export const STARTED_BY = "alloco.trace.started_by";

/** `links` without those that `apart` made. */
export const askedLinks = (links: ReadonlyArray<Tracer.SpanLink>) =>
  links.filter(({ attributes }) => !(STARTED_BY in attributes));

/**
 * Runs `self` outside the span it is started under, so the spans it makes start their own traces,
 * each linked to the span left. A trace that never ends grows until the tracing backend refuses it.
 */
export const apart = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.updateContext(self, (context: Context.Context<R>) => {
    const left = Context.getOption(context, Tracer.ParentSpan);
    if (Option.isNone(left)) return context;
    // The span is in no effect's requirements, so a context without it still has all of `R`.
    const kept = new Map(context.mapUnsafe);
    kept.delete(Tracer.ParentSpan.key);
    return Context.add(Context.makeUnsafe<R>(kept), References.TracerSpanLinks, [
      ...askedLinks(Context.get(context, References.TracerSpanLinks)),
      { span: left.value, attributes: { [STARTED_BY]: left.value.traceId } },
    ]);
  });

/** As `apart`, without the links: they would point all that a fiber ever does at a span long gone. */
export const detached = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  apart(Effect.updateService(self, References.TracerSpanLinks, askedLinks));

/** Runs `self` in a span that starts its own trace, linked to the span it was started under. */
export const ownTrace =
  (name: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Tracer.ParentSpan>> =>
    apart(Effect.withSpan(self, name));

/**
 * The services `R` from the current context, without the span or the locks held where it is
 * captured: replayed later, they would add to a trace long over. The only way to capture a
 * context: lint refuses `Effect.context` elsewhere.
 */
export const services = <R>(): Effect.Effect<
  Context.Context<Exclude<Exclude<R, Tracer.ParentSpan>, LockOrder.Lifetime>>,
  never,
  R
> =>
  Effect.map(Effect.context<R>(), (context) =>
    LockOrder.forget(Context.omit(Tracer.ParentSpan, References.TracerSpanLinks)(context)),
  );
