/**
 * Keeps each trace within what a tracing backend accepts: Tempo refuses one of 5 MB, and all that
 * joins it later. A span that would join a trace that is full, or whose work ended long ago,
 * starts its own, linked to the parent it leaves.
 */
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import * as Background from "#fibers/Background.ts";
import * as Loops from "#fibers/Loops.ts";
import * as Spans from "#fibers/Spans.ts";

export const MAX_SPANS = 1000;
/** Well below 5 MB, as `sizeOf` only estimates. */
const MAX_BYTES = 2_000_000;
/** How long after its parent ended a span may still join the trace. */
const LATE_AFTER = Duration.toNanosUnsafe(Duration.seconds(30));
const REPORT_EVERY = Duration.minutes(1);
/** How deep `sizeOf` looks into a value. */
const DEPTH = 6;
/** What the export adds to each span and value. */
const SPAN_BYTES = 100;
const VALUE_BYTES = 8;

/** Marks the link from a span back to the parent it would have joined. */
export const SPLIT_LINK = "alloco.trace.split_from";
/** Marks the link from the span of a request to the trace context it came with. */
const INBOUND_LINK = "alloco.trace.inbound";

const splits = Metric.counter("alloco_traces_split_total", {
  description:
    "Spans that started their own trace because the one they would have joined had outlived them or was full",
  incremental: true,
});

/** About how many bytes `value` takes in an export. */
const sizeOf = (value: unknown, depth = 0): number => {
  if (typeof value === "string") return VALUE_BYTES + value.length;
  if (typeof value !== "object" || value === null || depth >= DEPTH) return VALUE_BYTES;
  const fields: ReadonlyArray<unknown> =
    value instanceof Error
      ? [value.message, value.stack, value.cause]
      : Array.isArray(value)
        ? value
        : Object.entries(value).flat();
  return fields.reduce<number>((sum, field) => sum + sizeOf(field, depth + 1), VALUE_BYTES);
};

const weigh = (span: Tracer.Span, exit: Exit.Exit<unknown, unknown>) =>
  SPAN_BYTES +
  sizeOf([
    span.name,
    [...span.attributes],
    span.links.map(({ attributes }) => attributes),
    "events" in span ? span.events : [],
    Exit.isFailure(exit) ? Cause.prettyErrors(exit.cause) : [],
  ]);

/** Whether the nearest of `span` and its ancestors that ended did so long before `now`. */
const isLate = (span: Tracer.AnySpan, now: bigint): boolean => {
  if (span._tag === "ExternalSpan") return false;
  if (span.status._tag === "Ended") return now - span.status.endTime > LATE_AFTER;
  return Option.exists(span.parent, (parent) => isLate(parent, now));
};

interface Trace {
  spans: number;
  bytes: number;
}

interface Split {
  readonly parent: string;
  readonly child: string;
  readonly reason: "late" | "full";
}

const budgeted = (inner: Tracer.Tracer, onSplit: (split: Split) => void) => {
  const traces = new WeakMap<Tracer.AnySpan, Trace>();

  /** Counts `span` in `trace` now, and its size once it ends with all its attributes. */
  const counted = (span: Tracer.Span, trace: Trace = { spans: 0, bytes: 0 }) => {
    // What is not sampled is not exported.
    if (!span.sampled) return span;
    traces.set(span, trace);
    trace.spans += 1;
    const end = span.end.bind(span);
    span.end = (endTime, exit) => {
      if (span.status._tag === "Started") trace.bytes += weigh(span, exit);
      end(endTime, exit);
    };
    return span;
  };

  return Tracer.make({
    ...(inner.context === undefined ? {} : { context: inner.context }),
    span: (options) => {
      const parent = Option.getOrUndefined(options.parent);
      if (options.root || parent === undefined) return counted(inner.span(options));
      // This one has a parent, which says where it comes from.
      const asked = { ...options, links: Spans.askedLinks(options.links) };
      const apart = (mark: string) =>
        counted(
          inner.span({
            ...asked,
            root: true,
            parent: Option.none(),
            links: [...asked.links, { span: parent, attributes: { [mark]: parent.traceId } }],
          }),
        );
      // A client could send all its requests with one trace context.
      if (parent._tag === "ExternalSpan") return apart(INBOUND_LINK);
      const trace = traces.get(parent);
      const isFull = trace !== undefined && (trace.spans >= MAX_SPANS || trace.bytes >= MAX_BYTES);
      const isOver = isLate(parent, asked.startTime);
      if (!isFull && !isOver) return counted(inner.span(asked), trace);
      onSplit({ parent: parent.name, child: asked.name, reason: isOver ? "late" : "full" });
      return apart(SPLIT_LINK);
    },
  });
};

/** Applies the budget to the current tracer, and reports each kind of split once a minute. */
export const layer = Layer.effect(
  Tracer.Tracer,
  Effect.gen(function* () {
    const pending = new Map<string, Split & { readonly spans: number }>();
    const inner = yield* Effect.tracer;
    const tracer = budgeted(inner, (split) => {
      const key = Object.values(split).join("\u0000");
      pending.set(key, { ...split, spans: (pending.get(key)?.spans ?? 0) + 1 });
    });
    const report = Effect.suspend(() => {
      const found = [...pending.values()];
      pending.clear();
      return Effect.forEach(
        found,
        ({ spans, ...split }) =>
          Effect.andThen(
            Effect.logWarning("trace.split").pipe(Effect.annotateLogs({ ...split, spans })),
            Metric.update(
              Metric.withAttributes(splits, { parent: split.parent, reason: split.reason }),
              spans,
            ),
          ),
        { concurrency: 1, discard: true },
      );
    });
    yield* report.pipe(
      Effect.delay(REPORT_EVERY),
      Loops.forever,
      Effect.withTracerEnabled(false),
      Background.forkScoped,
    );
    return tracer;
  }),
);
