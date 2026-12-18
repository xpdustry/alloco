/**
 * Spots spans shaped to grow one endless trace, which a tracing backend rejects once it is too
 * large (#88, #98, and the reconciler's event stream). `TraceBudget` contains the damage in
 * production; this fails the test that shows the shape, so it is fixed where it starts.
 *
 * - outlived: spans keep starting right under a span that already ended. A fiber forked inside a
 *   span, such as a loop a layer starts while it is built, adds one per round for as long as it
 *   runs. A one-off fork, such as a commit that finishes after its caller returned, adds one or two
 *   and nests the rest under them.
 * - endless: one child runs again and again under a span that is then interrupted. A consumer, loop
 *   or session that runs until shutdown or disconnect has this shape while its span is still open.
 *
 * Lint keeps the usual ways into these shapes shut: fibers start through `Background` or
 * `Attached`, loops run through `Loops`, a context is captured with `Spans.services`, and no span
 * is written around a loop that has no end of its own. This catches what is left, such as a span
 * around a stream that never ends: run that work `Spans.apart`, give each item its own trace
 * (`Spans.ownTrace`), or no tracing at all (`Effect.withTracerEnabled(false)`).
 */
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

export interface Finding {
  readonly kind: "outlived" | "endless";
  /** The span that ended, or that was interrupted. */
  readonly parent: string;
  /** The span that reached the limit. */
  readonly child: string;
}

/** Spans that may start right under a span after it ended. */
export const LATE_LIMIT = 5;
/**
 * Times one child may run under a span that is then interrupted. Bounded work that test teardown
 * interrupts repeats a child at most 7 times in the suite; the loops this caught, 10 to hundreds.
 */
export const REPEAT_LIMIT = 10;

export const describeFinding = (finding: Finding): string =>
  finding.kind === "outlived"
    ? `"${finding.child}" and ${LATE_LIMIT - 1} more started under "${finding.parent}" after it ended: a fiber forked inside "${finding.parent}" keeps adding to its trace`
    : `"${finding.child}" ran ${REPEAT_LIMIT}+ times under "${finding.parent}", which was then interrupted: a loop under one span grows one endless trace`;

export interface Options {
  /**
   * Whether a span with this name is one to judge. Test harnesses start servers and fibers that
   * outlive their own spans; only spans production code makes are held to these limits.
   */
  readonly judges?: ((name: string) => boolean) | undefined;
  /** Counts as they grow, for tuning the limits. */
  readonly observe?:
    | ((kind: Finding["kind"], parent: string, child: string, count: number) => void)
    | undefined;
}

/** Wraps `inner`, reporting each span that reaches a limit once. */
export const watch = (
  inner: Tracer.Tracer,
  report: (finding: Finding) => void,
  options: Options = {},
): Tracer.Tracer => {
  const judges = options.judges ?? (() => true);
  const late = new WeakMap<Tracer.AnySpan, number>();
  const children = new WeakMap<Tracer.AnySpan, Map<string, number>>();
  return Tracer.make({
    span(spanOptions) {
      const span = inner.span(spanOptions);
      const name = spanOptions.name;
      if (judges(name)) {
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          if (!Exit.hasInterrupts(exit)) return;
          for (const [child, count] of children.get(span) ?? []) {
            options.observe?.("endless", name, child, count);
            if (count >= REPEAT_LIMIT) report({ kind: "endless", parent: name, child });
          }
        };
      }
      if (Option.isNone(spanOptions.parent) || spanOptions.root) return span;
      const parent = spanOptions.parent.value;
      if (parent._tag !== "Span" || !judges(parent.name)) return span;
      const seen = children.get(parent) ?? new Map<string, number>();
      seen.set(name, (seen.get(name) ?? 0) + 1);
      children.set(parent, seen);
      if (parent.status._tag !== "Ended") return span;
      const count = (late.get(parent) ?? 0) + 1;
      late.set(parent, count);
      options.observe?.("outlived", parent.name, name, count);
      if (count === LATE_LIMIT) report({ kind: "outlived", parent: parent.name, child: name });
      return span;
    },
    ...(inner.context === undefined ? {} : { context: inner.context }),
  });
};
