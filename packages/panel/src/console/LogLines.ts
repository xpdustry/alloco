import type { Console, Runtime } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount, type View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { VirtualList } from "effect/ui/kit";

import { HISTORY, type Hole, type Older } from "../api/consoleBuffer.ts";
import { describeRun } from "../server/runs.ts";
import { Button } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { watchSize } from "../ui/watchSize.ts";
import { ansiSpans } from "./ansi.ts";
import type { LogEntry, Match } from "./logSearch.ts";
import { LogAction, type LogState, searchOf } from "./logState.ts";
import type { RunMark } from "./runMarks.ts";

const LINE_HEIGHT = 19.5;

const INKS: Readonly<Record<Console.ConsoleLine["stream"], string>> = {
  stdout: "text-foreground/90",
  stderr: "text-foreground/90",
  stdin: "text-info-foreground",
};

interface TextLine extends LogEntry {
  readonly at?: DateTime.Utc;
  readonly stream?: Console.ConsoleLine["stream"];
}

export type LogRow =
  | { readonly kind: "line"; readonly line: TextLine }
  | { readonly kind: "hole"; readonly hole: Hole }
  | { readonly kind: "mark"; readonly mark: RunMark<Runtime.UnitRun> };

export const keyOf = (row: LogRow) => {
  switch (row.kind) {
    case "line":
      return `${row.line.seq}`;
    // A range that is being read back shrinks from its start.
    case "hole":
      return `hole-${row.hole.to}`;
    case "mark":
      return `${row.mark.kind}-${row.mark.run.id}`;
  }
};

const MATCH_MARGIN = 24;
const RESIZE_HOLD_MS = 350;

/** Keeps a followed log pinned to its newest line while the viewport resizes (e.g. mobile keyboard). */
const PinOnResize = Mount.makeStream(
  "PinOnResize",
  { args: { pinned: Schema.Boolean } },
  (box: HTMLElement, initial, changes) =>
    Stream.fromEffectDrain(
      Effect.gen(function* () {
        let pinned = initial.pinned;
        let lastHeight = box.clientHeight;
        let holdUntil = 0;
        const holdEnd = () => {
          const height = box.clientHeight;
          if (Math.abs(height - lastHeight) <= 1) return;
          lastHeight = height;
          if (!pinned) return;
          holdUntil = performance.now() + RESIZE_HOLD_MS;
          box.scrollTop = box.scrollHeight;
        };
        const release = () => {
          holdUntil = 0;
        };
        const onScroll = () => {
          if (pinned && performance.now() < holdUntil) {
            box.scrollTop = box.scrollHeight;
          }
        };
        const stopSize =
          typeof ResizeObserver === "undefined" ? () => {} : watchSize([box], holdEnd);
        const inputs = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
        for (const event of inputs) box.addEventListener(event, release, { passive: true });
        box.addEventListener("scroll", onScroll, { capture: true, passive: true });
        window.visualViewport?.addEventListener("resize", holdEnd, { passive: true });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            stopSize();
            for (const event of inputs) box.removeEventListener(event, release);
            box.removeEventListener("scroll", onScroll, { capture: true });
            window.visualViewport?.removeEventListener("resize", holdEnd);
          }),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            pinned = next.pinned;
            lastHeight = box.clientHeight;
            if (!pinned) holdUntil = 0;
          }),
        );
      }),
    ),
);

/** Scrolls a log that does not wrap sideways to its current match. The list scrolls to the line. */
const RevealMatch = Mount.makeStream(
  "RevealMatch",
  { args: { seq: Schema.Finite, from: Schema.Finite } },
  (match: HTMLElement, _, changes) => {
    const reveal = Effect.sync(() => {
      const box = match.closest<HTMLElement>('[data-scroll="both"]');
      if (box === null) return;
      const [target, area] = [match.getBoundingClientRect(), box.getBoundingClientRect()];
      if (target.left < area.left || target.right > area.right)
        box.scrollLeft += target.left - area.left - MATCH_MARGIN;
    });
    return Stream.fromEffectDrain(
      Effect.andThen(
        reveal,
        Stream.runForEach(changes, () => reveal),
      ),
    );
  },
);

const clock = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", timeStyle: "medium" });

/** Match offsets are over the whole line. One match can cross several colours. */
const LineText = <M>(
  h: Html.H<M>,
  { seq, text }: Pick<LogEntry, "seq" | "text">,
  matches: ReadonlyArray<Match> | undefined,
  current: number | null,
) => {
  let offset = 0;
  return ansiSpans(text).map((span) => {
    const start = offset;
    offset += span.text.length;
    const inside = (matches ?? []).filter(({ from, to }) => from < offset && to > start);
    const ends = inside.map(({ to }) => Math.min(to, offset) - start);
    const pieces = inside.flatMap(({ from, to }, index) => {
      const begin = Math.max(from, start) - start;
      const active = from === current;
      const opens = active && from >= start;
      const mark = h.mark
        .class(
          active
            ? "bg-warning-foreground text-primary-foreground"
            : "bg-warning/25 text-foreground",
        )
        .attrs({
          "aria-current": opens ? "true" : undefined,
          "data-active": active ? "" : undefined,
        });
      return [
        span.text.slice(ends[index - 1] ?? 0, begin),
        (opens ? mark.onMount(RevealMatch({ seq, from })) : mark).children(
          span.text.slice(begin, to - start),
        ),
      ];
    });
    return h.span
      .class(span.className)
      .style({ color: span.style?.color, backgroundColor: span.style?.backgroundColor })
      .children(pieces, span.text.slice(ends.at(-1) ?? 0));
  });
};

/** One line of finished output, in the colours its program chose. */
export const OutputLine = <M>(h: Html.H<M>, text: string, wrap: boolean) =>
  h.div
    .class(
      "min-h-lh text-foreground/90",
      wrap ? "wrap-anywhere whitespace-pre-wrap" : "w-max min-w-full whitespace-pre",
    )
    .children(LineText(h, { seq: 0, text }, undefined, null));

const LineBody = <M>(
  h: Html.H<M>,
  line: TextLine,
  matches: ReadonlyArray<Match> | undefined,
  current: number | null,
  wrap: boolean,
  stamps: boolean,
) =>
  h.div
    .class("flex min-h-lh gap-2 sm:gap-3")
    .attr("data-seq", `${line.seq}`)
    .children(
      stamps && line.at !== undefined
        ? h.time
            .class("shrink-0 font-mono text-muted-foreground tabular-nums select-none")
            .attr("datetime", DateTime.formatIso(line.at))
            .children(clock(line.at))
        : null,
      h.span
        .class(
          wrap ? "min-w-0 wrap-anywhere whitespace-pre-wrap" : "shrink-0 whitespace-pre",
          INKS[line.stream ?? "stdout"],
        )
        .children(line.stream === "stdin" ? "> " : null, LineText(h, line, matches, current)),
    );

/** A line that a search cannot reach, for a preview. */
export const PlainLine = <M>(
  h: Html.H<M>,
  line: TextLine,
  { wrap, stamps }: Pick<LogState, "wrap" | "stamps">,
) => LineBody(h, line, undefined, null, wrap, stamps);

const CODED: ReadonlySet<Runtime.RunCause | null> = new Set(["crash", "oom", "manual_stop"]);

const MARK_INK: Readonly<Partial<Record<ReturnType<typeof describeRun>["tone"], string>>> = {
  destructive: "text-destructive",
  warning: "text-warning-foreground",
};

const MarkBody = <M>(h: Html.H<M>, { kind, run }: RunMark<Runtime.UnitRun>) => {
  const exited = kind === "exited" ? run.exitedAt : null;
  const view = describeRun(run, false);
  const code = CODED.has(run.cause) && run.exitCode !== null ? ` (code ${run.exitCode})` : "";
  const at = exited ?? run.startedAt;
  return h.div
    .class(
      "flex items-center gap-2 py-1 font-sans select-none",
      (exited === null ? undefined : MARK_INK[view.tone]) ?? "text-muted-foreground",
    )
    .attr("role", "note")
    .children(
      h.span.class("h-px w-6 shrink-0 bg-current opacity-30").attr("aria-hidden", "true"),
      h.span
        .class("shrink-0")
        .children(
          exited !== null
            ? `${view.label}${code} at `
            : kind === "restarted"
              ? "Restarted at "
              : "Started at ",
          h.time
            .class("font-mono tabular-nums")
            .attr("datetime", DateTime.formatIso(at))
            .children(clock(at)),
        ),
      h.span.class("h-px min-w-6 flex-1 bg-current opacity-30").attr("aria-hidden", "true"),
    );
};

const holeText = ({ from, to, state }: Hole) => {
  const count = to - from + 1;
  const lines = count === 1 ? "1 line" : `${count.toLocaleString("en")} lines`;
  switch (state) {
    case "loading":
      return `${lines} still loading…`;
    case "retrying":
      return `${lines} could not be loaded yet. Retrying…`;
    case "skipped":
      return `${lines} skipped: the console fell too far behind.`;
    case "pruned":
      return `${lines} ${count === 1 ? "was" : "were"} pruned before they could be loaded.`;
  }
};

const HoleBody = <M>(h: Html.H<M>, hole: Hole) =>
  h.div.class("py-0.5").children(
    h.div
      .class(
        "rounded-sm border border-dashed px-2 py-0.5 font-sans select-none",
        hole.state === "pruned"
          ? "border-border text-muted-foreground"
          : "border-warning-border bg-warning-surface text-warning-foreground",
      )
      .attr("role", "note")
      .children(holeText(hole)),
  );

interface OlderLines<M> {
  readonly state: Older;
  readonly onLoad: M;
}

const CAPPED = `Showing as much as this tab keeps: ${HISTORY.lines.toLocaleString("en")} lines or ${HISTORY.text / 1024 / 1024} MiB of text. Past runs keep the rest.`;

const OlderState = <M>(h: Html.H<M>, { state, onLoad }: OlderLines<M>) => {
  switch (state) {
    case "start":
      return [h.span("Start of saved output")];
    case "loading":
      return [h.span("Loading older lines…")];
    case "capped":
      return [h.span(CAPPED)];
    case "more":
    case "failed":
      return [
        state === "failed" ? h.span("Older lines could not be loaded.") : null,
        Button(h, {
          size: "xs",
          variant: "ghost",
          className: "-ml-2 font-sans",
          onPress: onLoad,
          children: [Icon(h, "arrowUp"), state === "failed" ? "Retry" : "Load older lines"],
        }),
      ];
  }
};

const OlderRow = <M>(h: Html.H<M>, older: OlderLines<M>) =>
  h.div
    .key("older")
    .class(
      "mb-1 flex min-h-7 items-center gap-2 font-sans text-muted-foreground select-none pointer-coarse:min-h-11",
    )
    .attr("role", older.state === "loading" ? "status" : undefined)
    .children(OlderState(h, older));

const RowBody = <M>(
  h: Html.H<M>,
  row: LogRow,
  matches: ReadonlyArray<Match> | undefined,
  current: number | null,
  wrap: boolean,
  stamps: boolean,
) => {
  switch (row.kind) {
    case "line":
      return LineBody(h, row.line, matches, current, wrap, stamps);
    case "hole":
      return HoleBody(h, row.hole);
    case "mark":
      return MarkBody(h, row.mark);
  }
};

export const LogLines = <M, const E extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly rows: ReadonlyArray<LogRow>;
    readonly keys: ReadonlyArray<string>;
    readonly state: LogState;
    readonly search?: ReturnType<typeof searchOf>;
    readonly on: (action: LogAction) => M;
    /** Names the numbering of the lines, which starts over when the console does. */
    readonly dataset?: string;
    /** What lies before the oldest line, where more can be loaded. */
    readonly older?: OlderLines<M> | undefined;
    /** Said in place of the lines while there are none. */
    readonly empty: E;
    /** Where a log shorter than its box sits. */
    readonly settles?: "start" | "end";
    /** Beside other content, where a line starts further in. */
    readonly compact?: boolean;
    readonly className?: string;
    readonly inset?: string;
  },
) => {
  const { label, rows, keys, state, search, on, older, compact = false } = options;
  const { wrap, stamps, follow } = state;
  const current = search?.current;
  const isEmpty = rows.length === 0;
  const pinned = follow && current === undefined && !isEmpty;
  return h.div
    .key("log")
    .class(cn("relative flex min-h-0 flex-col", options.className))
    .children(
      VirtualList(h, {
        key: "lines",
        props: {
          count: rows.length,
          itemSize: LINE_HEIGHT,
          keys,
          ...(options.dataset === undefined ? {} : { dataset: options.dataset }),
          overscan: 12,
          contentAlignment: isEmpty ? "start" : (options.settles ?? "start"),
          scrollTo: state.scroll,
          ...(pinned ? { followEnd: { threshold: 24 } } : {}),
        },
        onEmit: {
          Scrolled: ({ atEnd, offset, height }) =>
            on(LogAction.Scrolled({ atEnd, nearStart: offset < height, height })),
        },
        view: (list) =>
          list
            .viewport(
              h.div
                .class(
                  "fade-scroll min-h-0 flex-1 py-3 font-mono text-xs leading-relaxed outline-none focus-ring-inset sm:px-4",
                  compact ? "px-3" : "px-2.5",
                  wrap ? "overflow-x-hidden overflow-y-auto" : "overflow-auto",
                  options.inset,
                )
                .onMount(PinOnResize({ pinned })),
            )
            .attrs({
              role: "log",
              "aria-live": "off",
              "aria-label": label,
              tabindex: "0",
              "data-scroll": wrap ? "y" : "both",
            })
            .children(
              isEmpty ? h.div.key("empty").children(options.empty) : null,
              older === undefined || isEmpty ? null : OlderRow(h, older),
              list.list(h.div.class("min-w-full")).children(
                list.items.flatMap((index) => {
                  const row = rows[index];
                  if (row === undefined) return [];
                  const seq = row.kind === "line" ? row.line.seq : null;
                  return [
                    list
                      .item({ element: h.div, index })
                      .children(
                        h.lazy(
                          RowBody,
                          row,
                          seq === null ? undefined : search?.byLine.get(seq),
                          current !== undefined && current.seq === seq ? current.from : null,
                          wrap,
                          stamps,
                        ),
                      ),
                  ];
                }),
              ),
            ),
      }),
      follow || current !== undefined || isEmpty
        ? null
        : h.div
            .key("latest")
            .class(
              "pointer-events-none absolute inset-x-0 bottom-2 flex animate-in justify-center duration-200 fade-in slide-in-from-bottom-2 motion-reduce:animate-none",
            )
            .children(
              Button(h, {
                size: "xs",
                variant: "secondary",
                className:
                  "pointer-events-auto rounded-full shadow-lg shadow-black/60 pointer-coarse:px-3",
                onPress: on(LogAction.AskedLatest()),
                children: [Icon(h, "arrowDown"), "Jump to latest"],
              }),
            ),
    );
};
