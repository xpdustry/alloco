import { countsOf, diffLines, finalNewlineChange } from "../recipes/diff.ts";
import { DiffLines } from "../recipes/DiffLines.tsx";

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
      <DiffLines lines={lines} />
    </div>
  );
}
