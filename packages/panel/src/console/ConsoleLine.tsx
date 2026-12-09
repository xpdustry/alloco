/**
 * Renders a console line with ANSI SGR styling. Stderr looks like stdout: many daemons (PostgreSQL,
 * Valkey, nginx, Go and Python loggers) write their normal logs there.
 */
import type { Schemas } from "../api/client.ts";
import type { Hole } from "../api/console.ts";
import { cn } from "../ui/cn.ts";
import { Clock } from "../ui/Time.tsx";
import { describeRun } from "../units/runs.ts";
import { ansiSpans } from "./ansi.ts";
import type { RunMark } from "./runMarks.ts";

const STREAM_INK: Readonly<Record<Schemas["ConsoleStream"], string>> = {
  stdout: "text-foreground/90",
  stderr: "text-foreground/90",
  stdin: "text-info-foreground",
};

export function AnsiText({ text }: { readonly text: string }) {
  return ansiSpans(text).map((span, index) =>
    span.className === "" && span.style === undefined ? (
      span.text
    ) : (
      // oxlint-disable-next-line react/no-array-index-key -- spans are positional runs of one immutable line.
      <span key={index} className={span.className} style={span.style}>
        {span.text}
      </span>
    ),
  );
}

export function ConsoleLineRow({
  line,
  wrap,
  stamps,
}: {
  readonly line: Schemas["ConsoleLine"];
  readonly wrap: boolean;
  readonly stamps: boolean;
}) {
  return (
    <div className="flex gap-3">
      {stamps ? (
        <Clock
          at={line.at}
          precision="seconds"
          className="shrink-0 text-muted-foreground select-none"
        />
      ) : null}
      <span
        className={cn(
          wrap ? "min-w-0 break-all whitespace-pre-wrap" : "shrink-0 whitespace-pre",
          STREAM_INK[line.stream],
        )}
      >
        {line.stream === "stdin" ? "> " : ""}
        <AnsiText text={line.text} />
      </span>
    </div>
  );
}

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
          : "border-warning/40 bg-warning/10 text-warning-foreground",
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
        {ended ? `${view.label}${code} at ` : "Started at "}
        <Clock at={ended ? (run.exitedAt ?? run.startedAt) : run.startedAt} precision="seconds" />
      </span>
      <span aria-hidden className="h-px min-w-6 flex-1 bg-current opacity-30" />
    </div>
  );
}
