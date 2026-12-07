import {
  countsOf,
  diffLines,
  finalNewlineChange,
  lineKey,
  partsOf,
  type DiffLine,
} from "../recipes/diff.ts";
import { cn } from "../ui/cn.ts";

const MARKS: Readonly<Record<DiffLine["kind"], string>> = { same: " ", removed: "-", added: "+" };

const TONES: Readonly<Record<DiffLine["kind"], string>> = {
  same: "",
  removed: "bg-destructive/10 text-destructive",
  added: "bg-success/10 text-success",
};

function Line({ line }: { readonly line: DiffLine }) {
  const number = line.kind === "added" ? line.after : line.before;
  return (
    <div className={cn("flex min-w-max", TONES[line.kind])}>
      <span className="w-12 shrink-0 pr-2 text-right text-muted-foreground tabular-nums select-none">
        {number}
      </span>
      <span aria-hidden className="w-4 shrink-0 select-none">
        {MARKS[line.kind]}
      </span>
      <span className="pr-4 whitespace-pre">{line.text}</span>
    </div>
  );
}

export function TextDiff({ before, after }: { readonly before: string; readonly after: string }) {
  const lines = diffLines(before, after);
  const counts = countsOf(lines);
  const newline = finalNewlineChange(before, after);
  if (counts.added + counts.removed === 0) {
    return (
      <p className="rounded-lg border px-3 py-6 text-center text-sm text-muted-foreground">
        {newline === null
          ? "Your text matches the file on disk."
          : "Only the trailing newline differs."}
      </p>
    );
  }
  return (
    <div className="flex min-h-0 flex-col gap-2">
      <div className="flex gap-3 text-xs">
        <span className="text-success tabular-nums">+{counts.added}</span>
        <span className="text-destructive tabular-nums">-{counts.removed}</span>
      </div>
      <div className="max-h-128 overflow-auto rounded-lg border py-1 font-mono text-xs leading-5">
        {partsOf(lines).map((part) =>
          part.kind === "folded" ? (
            <div key={part.start} className="bg-muted/40 px-3 py-0.5 text-muted-foreground">
              {part.count} unchanged {part.count === 1 ? "line" : "lines"}
            </div>
          ) : (
            part.lines.map((line) => <Line key={lineKey(line)} line={line} />)
          ),
        )}
      </div>
    </div>
  );
}
