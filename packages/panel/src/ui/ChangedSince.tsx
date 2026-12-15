import { Button } from "./Button.tsx";

export function ChangedSince({
  moved,
  onRestart,
}: {
  readonly moved: boolean;
  readonly onRestart: () => void;
}) {
  if (!moved) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
    >
      <span>
        This changed while you were editing. Reload to discard your edits and start again.
      </span>
      <Button size="sm" variant="ghost" className="pointer-coarse:min-h-10" onClick={onRestart}>
        Reload
      </Button>
    </div>
  );
}
