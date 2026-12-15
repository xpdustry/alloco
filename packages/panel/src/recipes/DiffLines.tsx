import { cn } from "../ui/cn.ts";
import { lineKey, partsOf, type DiffLine } from "./diff.ts";

const NUMBER = "shrink-0 pr-2 text-right text-muted-foreground tabular-nums select-none";
const MARKS: Readonly<Record<DiffLine["kind"], string>> = { same: " ", removed: "-", added: "+" };

const TONES: Readonly<Record<DiffLine["kind"], string>> = {
  same: "",
  removed: "bg-destructive/10 text-destructive",
  added: "bg-success/10 text-success",
};

function Line({ line, dual }: { readonly line: DiffLine; readonly dual: boolean }) {
  const before = line.kind === "added" ? null : line.before;
  const after = line.kind === "removed" ? null : line.after;
  return (
    <div className={cn("flex min-w-max", TONES[line.kind])}>
      <span className={cn(NUMBER, dual ? "w-10" : "w-12")}>
        {dual ? before : (before ?? after)}
      </span>
      {dual ? <span className={cn(NUMBER, "w-10")}>{after}</span> : null}
      <span aria-hidden className="w-4 shrink-0 select-none">
        {MARKS[line.kind]}
      </span>
      <span className="pr-4 whitespace-pre">{line.text}</span>
    </div>
  );
}

/** Recipe revisions have two numbered sources. The file editor uses one gutter. */
export function DiffLines({
  lines,
  dual = false,
}: {
  readonly lines: ReadonlyArray<DiffLine>;
  readonly dual?: boolean;
}) {
  return (
    <div className="max-h-128 overflow-auto rounded-lg border py-1 font-mono text-xs leading-5">
      {partsOf(lines).map((part) =>
        part.kind === "folded" ? (
          <div key={part.start} className="bg-muted/40 px-3 py-0.5 text-muted-foreground">
            {part.count} unchanged {part.count === 1 ? "line" : "lines"}
          </div>
        ) : (
          part.lines.map((line) => <Line key={lineKey(line)} line={line} dual={dual} />)
        ),
      )}
    </div>
  );
}
