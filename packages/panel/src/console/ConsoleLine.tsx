/**
 * Renders a console line with ANSI SGR styling. Stderr looks like stdout: many daemons (PostgreSQL,
 * Valkey, nginx, Go and Python loggers) write their normal logs there.
 */
import type { Schemas } from "../api/client.ts";
import type { Hole } from "../api/console.ts";
import { cn } from "../ui/cn.ts";
import { Clock } from "../ui/Time.tsx";
import { ansiSpans } from "./ansi.ts";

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

export function ConsoleLineRow({ line }: { readonly line: Schemas["ConsoleLine"] }) {
  return (
    <div className="flex gap-3">
      <Clock
        at={line.at}
        precision="seconds"
        className="shrink-0 text-muted-foreground select-none"
      />
      <span className={cn("min-w-0 break-all whitespace-pre-wrap", STREAM_INK[line.stream])}>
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
