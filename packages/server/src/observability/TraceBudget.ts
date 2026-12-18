/**
 * Keeps every trace within what a tracing backend accepts, whatever the code that makes it does.
 *
 * A span that stays open as long as a loop, stream or consumer does, or a fiber forked inside a
 * span that ended, parents everything the loop makes, and all of it joins one trace. Tempo rejects
 * such a trace as too large and drops what joins it after that. So a span starts a trace of its
 * own, linked to the parent it would have joined, when:
 * - late: its nearest ancestor that ended did so more than 30 s before it started, which only a
 *   fiber that outlives its span does;
 * - full: its trace already holds 1,000 spans, which only a span open as long as a loop reaches;
 * - inbound: its parent came in with a request. A client polling under one span, or pinning a
 *   `traceparent`, would put every request it makes into one trace; this node never receives the
 *   client's spans anyway.
 * Late and full splits are logged once a minute with the names to fix.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Tracer from "effect/Tracer";

/**
 * Far more than any request or operation needs. A span with its SQL text is about 1 KB, so a full
 * trace is around 1 MB, well under Tempo's 5 MB.
 */
export const MAX_SPANS = 1000;
/** Traces counted at once; the least recently extended is forgotten first. */
const MAX_TRACES = 20_000;
/** How long after an ancestor ended a span may still join its trace. */
const LATE_AFTER_NANOS = 30_000_000_000n;

export type Reason = "late" | "full";

/** The span that would have been joined, the one that started its own trace instead, and why. */
export interface Split {
  readonly parent: string;
  readonly child: string;
  readonly reason: Reason;
}

export interface Options {
  readonly maxSpans?: number | undefined;
  readonly maxTraces?: number | undefined;
  readonly onSplit: (split: Split) => void;
}

/** Marks the link from a split span back to the parent it would have joined. */
export const SPLIT_LINK = "alloco.trace.split_from";
/** Marks the link from a request's span to the trace context it came with. */
export const INBOUND_LINK = "alloco.trace.inbound";

const parentOf = (span: Tracer.AnySpan): Option.Option<Tracer.AnySpan> =>
  span._tag === "Span" ? span.parent : Option.none();

/** Whether `span` or an ancestor ended more than `LATE_AFTER_NANOS` before `startTime`. */
const endedLongBefore = (span: Tracer.AnySpan, startTime: bigint): boolean => {
  // Without timing, every start time is 0 and nothing can be told late.
  if (startTime === 0n) return false;
  let current: Option.Option<Tracer.AnySpan> = Option.some(span);
  while (Option.isSome(current)) {
    const found = current.value;
    if (found._tag === "Span" && found.status._tag === "Ended") {
      return startTime - found.status.endTime > LATE_AFTER_NANOS;
    }
    current = parentOf(found);
  }
  return false;
};

/** Wraps `inner`, giving each span that would grow a trace too far a trace of its own. */
export const wrap = (inner: Tracer.Tracer, options: Options): Tracer.Tracer => {
  const maxSpans = options.maxSpans ?? MAX_SPANS;
  const maxTraces = options.maxTraces ?? MAX_TRACES;
  // Insertion order is recency: a trace that grows moves to the end.
  const counts = new Map<string, number>();
  const count = (traceId: string) => {
    const next = (counts.get(traceId) ?? 0) + 1;
    counts.delete(traceId);
    counts.set(traceId, next);
    if (counts.size > maxTraces) {
      const oldest = counts.keys().next();
      if (oldest.done !== true) counts.delete(oldest.value);
    }
  };
  const reasonFor = (
    parent: Tracer.Span,
    spanOptions: Parameters<Tracer.Tracer["span"]>[0],
  ): Reason | undefined => {
    if (endedLongBefore(parent, spanOptions.startTime)) return "late";
    if ((counts.get(parent.traceId) ?? 0) >= maxSpans) return "full";
    return undefined;
  };
  const own = (
    spanOptions: Parameters<Tracer.Tracer["span"]>[0],
    parent: Tracer.AnySpan,
    mark: string,
  ) =>
    inner.span({
      ...spanOptions,
      root: true,
      parent: Option.none(),
      links: [...spanOptions.links, { span: parent, attributes: { [mark]: parent.traceId } }],
    });
  return Tracer.make({
    span(spanOptions) {
      const parent = spanOptions.parent;
      if (spanOptions.root || Option.isNone(parent)) {
        const span = inner.span(spanOptions);
        if (span.sampled) count(span.traceId);
        return span;
      }
      if (parent.value._tag === "ExternalSpan") {
        const span = own(spanOptions, parent.value, INBOUND_LINK);
        if (span.sampled) count(span.traceId);
        return span;
      }
      const reason = reasonFor(parent.value, spanOptions);
      const span =
        reason === undefined ? inner.span(spanOptions) : own(spanOptions, parent.value, SPLIT_LINK);
      if (reason !== undefined) {
        options.onSplit({ parent: parent.value.name, child: spanOptions.name, reason });
      }
      // Spans left unsampled are never exported, so they take no room in a trace.
      if (span.sampled) count(span.traceId);
      return span;
    },
    ...(inner.context === undefined ? {} : { context: inner.context }),
  });
};

const splits = Metric.counter("alloco_traces_split_total", {
  description:
    "Spans that started their own trace because the one they would have joined had outlived them or was full",
  incremental: true,
});

const FLUSH_EVERY = "1 minute";

/**
 * Applies the budget to the tracer the layers below provide. Splits are logged as `trace.split`
 * warnings, one per parent, child and reason a minute, and counted in `alloco_traces_split_total`.
 */
export const layer = (options: Omit<Options, "onSplit"> = {}): Layer.Layer<never> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const pending = new Map<string, { split: Split; count: number }>();
      const inner = yield* Effect.tracer;
      const tracer = wrap(inner, {
        ...options,
        onSplit: (split) => {
          const key = `${split.parent}\u0000${split.child}\u0000${split.reason}`;
          const seen = pending.get(key);
          if (seen === undefined) pending.set(key, { split, count: 1 });
          else seen.count += 1;
        },
      });
      const flush = Effect.suspend(() => {
        const drained = [...pending.values()];
        pending.clear();
        return Effect.forEach(
          drained,
          ({ split, count }) =>
            Effect.logWarning("trace.split").pipe(
              Effect.annotateLogs({
                parent: split.parent,
                child: split.child,
                reason: split.reason,
                spans: count,
              }),
              Effect.andThen(
                Metric.update(
                  splits.pipe(
                    Metric.withAttributes({ parent: split.parent, reason: split.reason }),
                  ),
                  count,
                ),
              ),
            ),
          { concurrency: 1, discard: true },
        );
      });
      yield* flush.pipe(
        Effect.repeat(Schedule.spaced(FLUSH_EVERY)),
        Effect.withTracerEnabled(false),
        Effect.forkScoped,
      );
      return Context.make(Tracer.Tracer, tracer);
    }),
  );
