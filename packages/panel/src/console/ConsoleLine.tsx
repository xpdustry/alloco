/**
 * Renders a console line with ANSI SGR styling. Stderr looks like stdout: many daemons (PostgreSQL,
 * Valkey, nginx, Go and Python loggers) write their normal logs there.
 */
import { memo, type ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import type { Hole } from "../api/console.ts";
import { cn } from "../ui/cn.ts";
import { Clock } from "../ui/Time.tsx";
import { describeRun } from "../units/runs.ts";
import { ansiSpans } from "./ansi.ts";
import type { Match } from "./logSearch.ts";
import { LogLine } from "./LogView.tsx";
import type { RunMark } from "./runMarks.ts";

const STREAM_INK: Readonly<Record<Schemas["ConsoleStream"], string>> = {
  stdout: "text-foreground/90",
  stderr: "text-foreground/90",
  stdin: "text-info-foreground",
};

interface Highlights {
  readonly matches?: ReadonlyArray<Match> | undefined;
  readonly current?: number | undefined;
}

/** Match offsets are over the whole line. A single hit can cross several ANSI runs. */
export function AnsiText({ text, matches, current }: Highlights & { readonly text: string }) {
  let offset = 0;
  let index = 0;
  return ansiSpans(text).map((span) => {
    const start = offset;
    offset += span.text.length;
    const pieces: ReactNode[] = [];
    let cursor = start;
    let hit = matches?.[index];
    while (hit !== undefined && hit.from < offset) {
      const first = Math.max(start, hit.from);
      if (first > cursor) pieces.push(span.text.slice(cursor - start, first - start));
      const active = hit.from === current;
      pieces.push(
        <mark
          key={hit.from}
          aria-current={active && first === hit.from ? "true" : undefined}
          data-active={active ? "" : undefined}
          className={
            active
              ? "bg-warning-foreground text-primary-foreground"
              : "bg-warning/25 text-foreground"
          }
        >
          {span.text.slice(first - start, hit.to - start)}
        </mark>,
      );
      cursor = hit.to;
      if (cursor > offset) break;
      index++;
      hit = matches?.[index];
    }
    const content = pieces.length === 0 ? span.text : [...pieces, span.text.slice(cursor - start)];
    return span.className === "" && span.style === undefined && !pieces.length ? (
      span.text
    ) : (
      <span key={start} className={span.className} style={span.style}>
        {content}
      </span>
    );
  });
}

/** Memoised: a console holding a long history re-renders only the lines that changed. */
export const ConsoleLineRow = memo(function ConsoleLineRow({
  line,
  matches,
  current,
  wrap,
  stamps,
}: Highlights & {
  readonly line: Schemas["ConsoleLine"];
  readonly wrap: boolean;
  readonly stamps: boolean;
}) {
  return (
    <LogLine
      at={line.at}
      seq={line.seq}
      wrap={wrap}
      stamps={stamps}
      className={STREAM_INK[line.stream]}
    >
      {line.stream === "stdin" ? "> " : ""}
      <AnsiText text={line.text} matches={matches} current={current} />
    </LogLine>
  );
});

const holeText = (hole: Hole) => {
  const count = hole.to - hole.from + 1;
  const lines = count === 1 ? "1 line" : `${count.toLocaleString("en")} lines`;
  if (hole.state === "loading") return `${lines} still loading…`;
  if (hole.state === "retrying") return `${lines} could not be loaded yet. Retrying…`;
  if (hole.state === "skipped") return `${lines} skipped: the console fell too far behind.`;
  return `${lines} ${count === 1 ? "was" : "were"} pruned before they could be loaded.`;
};

export function HoleRow({ hole }: { readonly hole: Hole }) {
  return (
    <div
      role="note"
      className={cn(
        "my-0.5 rounded-sm border border-dashed px-2 py-0.5 font-sans select-none",
        hole.state === "pruned"
          ? "border-border text-muted-foreground"
          : "border-warning-border bg-warning-surface text-warning-foreground",
      )}
    >
      {holeText(hole)}
    </div>
  );
}

const CODED: ReadonlySet<Schemas["RunCause"] | null> = new Set(["crash", "oom", "manual_stop"]);

const MARK_INK: Readonly<Partial<Record<ReturnType<typeof describeRun>["tone"], string>>> = {
  danger: "text-destructive",
  warning: "text-warning-foreground",
};

export function RunMarkRow({ mark }: { readonly mark: RunMark<Schemas["UnitRun"]> }) {
  const { run } = mark;
  const ended = mark.kind === "exited" && run.exitedAt !== null;
  const view = describeRun(run, false);
  const code = CODED.has(run.cause) && run.exitCode !== null ? ` (code ${run.exitCode})` : "";
  return (
    <div
      role="note"
      className={cn(
        "flex items-center gap-2 py-1 font-sans select-none",
        (ended ? MARK_INK[view.tone] : undefined) ?? "text-muted-foreground",
      )}
    >
      <span aria-hidden className="h-px w-6 shrink-0 bg-current opacity-30" />
      <span className="shrink-0">
        {ended
          ? `${view.label}${code} at `
          : mark.kind === "restarted"
            ? "Restarted at "
            : "Started at "}
        <Clock at={ended ? (run.exitedAt ?? run.startedAt) : run.startedAt} precision="seconds" />
      </span>
      <span aria-hidden className="h-px min-w-6 flex-1 bg-current opacity-30" />
    </div>
  );
}
