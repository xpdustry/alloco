/**
 * Keeps every trace within what a tracing backend accepts, whatever the code that makes it does.
 *
 * A span that stays open as long as a loop, stream or consumer does, or a fiber forked inside a
 * span that ended, parents everything the loop makes, and all of it joins one trace. Tempo rejects
 * such a trace as too large and drops what joins it after that. So a span starts a trace of its
 * own, linked to the parent it would have joined, when:
 * - late: its nearest ancestor that ended did so more than 30 s before it started, which only a
 *   fiber that outlives its span does;
 * - full: its trace already holds 1,000 spans or about 2 MB of them, which only a span open as long
 *   as a loop reaches;
 * - inbound: its parent came in with a request. A client polling under one span, or pinning a
 *   `traceparent`, would put every request it makes into one trace; this node never receives the
 *   client's spans anyway.
 * Late and full splits are logged once a minute with the names to fix.
 */
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Tracer from "effect/Tracer";

import * as Background from "#fibers/Background.ts";
import * as Loops from "#fibers/Loops.ts";
import * as Spans from "#fibers/Spans.ts";

/**
 * Far more than any request or operation needs. Measured on a node's exported traces, a span is
 * 285 bytes on average and 1.3 KB at most (one with long SQL text), so a full trace is around
 * 0.3 MB, against the 5 MB Tempo accepts.
 */
export const MAX_SPANS = 1000;
/**
 * What the ended spans of a trace may weigh together, as `weigh` estimates it. A failed span
 * carries its error's message and stack trace, a few KB each or far more for an error that quotes
 * what it failed on, so a trace of failures fills up long before it holds 1,000 spans. Well under Tempo's 5 MB, as the estimate is rough.
 */
const MAX_BYTES = 2_000_000;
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
  readonly maxBytes?: number | undefined;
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

/** Ids, times, kind and status: what a span weighs before its name and attributes. */
const SPAN_BYTES = 100;
/** What a failure weighs at least: an exception event with its type, message and a short stack. */
const FAILURE_BYTES = 512;
/** How far down an error's `cause` chain the export goes, about. */
const CAUSE_DEPTH = 5;

/** How deep into an object attribute the weighing looks: deeper is rare and counted as small. */
const VALUE_DEPTH = 4;

/** An object attribute is exported as text: its keys and values, written out. */
const weighValue = (value: unknown, depth = 0): number => {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null || depth >= VALUE_DEPTH) return 8;
  if (Array.isArray(value)) {
    return value.reduce<number>((sum, item) => sum + weighValue(item, depth + 1), 8);
  }
  return Object.entries(value).reduce<number>(
    (sum, [key, item]) => sum + key.length + weighValue(item, depth + 1) + 4,
    8,
  );
};

/** The message of an error and its stack, with those of the errors that caused it. */
const weighError = (error: unknown, depth = 0): number => {
  if (typeof error === "string") return error.length * 2;
  if (!(error instanceof Error) || depth >= CAUSE_DEPTH) return 0;
  // The message is exported on its own and again at the top of the stack.
  return error.message.length + (error.stack?.length ?? 0) + weighError(error.cause, depth + 1);
};

/** What the exception events of a span that ended with `cause` weigh: one per failure or defect. */
const weighFailure = (cause: Cause.Cause<unknown>): number =>
  cause.reasons.reduce<number>((sum, reason) => {
    if (reason._tag === "Interrupt") return sum;
    return sum + FAILURE_BYTES + weighError(reason._tag === "Fail" ? reason.error : reason.defect);
  }, 0);

const weighAttributes = (attributes: Iterable<readonly [string, unknown]>) => {
  let bytes = 0;
  for (const [key, value] of attributes) bytes += key.length + weighValue(value) + 8;
  return bytes;
};

/** The events of a span, where the tracer keeps them on it as the OTLP one does. */
const eventsOf = (span: Tracer.Span): ReadonlyArray<unknown> => {
  const events: unknown = Reflect.get(span, "events");
  return Array.isArray(events) ? events : [];
};

const weighEvent = (event: unknown) => {
  if (!Array.isArray(event)) return 0;
  const [name, , attributes]: ReadonlyArray<unknown> = event;
  return (
    16 +
    (typeof name === "string" ? name.length : 0) +
    (typeof attributes === "object" && attributes !== null
      ? weighAttributes(Object.entries(attributes))
      : 0)
  );
};

/** About what `span` takes in an export once it ended with `exit`. */
export const weigh = (span: Tracer.Span, exit: Exit.Exit<unknown, unknown>): number =>
  SPAN_BYTES +
  span.name.length +
  weighAttributes(span.attributes) +
  span.links.length * 48 +
  eventsOf(span).reduce<number>((sum, event) => sum + weighEvent(event), 0) +
  (Exit.isFailure(exit) ? weighFailure(exit.cause) : 0);

interface Held {
  spans: number;
  bytes: number;
}

/** Wraps `inner`, giving each span that would grow a trace too far a trace of its own. */
export const wrap = (inner: Tracer.Tracer, options: Options): Tracer.Tracer => {
  const maxSpans = options.maxSpans ?? MAX_SPANS;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const maxTraces = options.maxTraces ?? MAX_TRACES;
  // Insertion order is recency: a trace that grows moves to the end.
  const held = new Map<string, Held>();
  const grow = (traceId: string, spans: number, bytes: number) => {
    const before = held.get(traceId);
    held.delete(traceId);
    held.set(traceId, {
      spans: (before?.spans ?? 0) + spans,
      bytes: (before?.bytes ?? 0) + bytes,
    });
    if (held.size > maxTraces) {
      const oldest = held.keys().next();
      if (oldest.done !== true) held.delete(oldest.value);
    }
  };
  /** Counts `span` in its trace now, and its weight once it ends, when its attributes are set. */
  const counted = (span: Tracer.Span) => {
    // Spans left unsampled are never exported, so they take no room in a trace.
    if (!span.sampled) return span;
    grow(span.traceId, 1, 0);
    const end = span.end.bind(span);
    span.end = (endTime, exit) => {
      // A trace forgotten since is not taken up again: that would push out one still growing.
      if (span.status._tag === "Started" && held.has(span.traceId)) {
        grow(span.traceId, 0, weigh(span, exit));
      }
      end(endTime, exit);
    };
    return span;
  };
  const reasonFor = (
    parent: Tracer.Span,
    spanOptions: Parameters<Tracer.Tracer["span"]>[0],
  ): Reason | undefined => {
    if (endedLongBefore(parent, spanOptions.startTime)) return "late";
    const trace = held.get(parent.traceId);
    if (trace !== undefined && (trace.spans >= maxSpans || trace.bytes >= maxBytes)) return "full";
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
    span(asked) {
      const parent = asked.parent;
      if (asked.root || Option.isNone(parent)) return counted(inner.span(asked));
      // Work running apart from a span links every span it makes back to it. A span that joins a
      // trace has its parent to say where it came from.
      const spanOptions = asked.links.some(Spans.isStartedBy)
        ? { ...asked, links: asked.links.filter((link) => !Spans.isStartedBy(link)) }
        : asked;
      if (parent.value._tag === "ExternalSpan") {
        return counted(own(spanOptions, parent.value, INBOUND_LINK));
      }
      const reason = reasonFor(parent.value, spanOptions);
      if (reason === undefined) return counted(inner.span(spanOptions));
      options.onSplit({ parent: parent.value.name, child: spanOptions.name, reason });
      return counted(own(spanOptions, parent.value, SPLIT_LINK));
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
        Loops.repeat({ schedule: Schedule.spaced(FLUSH_EVERY) }),
        Effect.withTracerEnabled(false),
        Background.forkScoped,
      );
      return Context.make(Tracer.Tracer, tracer);
    }),
  );
