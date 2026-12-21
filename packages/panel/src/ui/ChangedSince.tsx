import { Button } from "./Button.tsx";
import { Callout } from "./Callout.tsx";

export function ChangedSince({
  moved,
  onRestart,
}: {
  readonly moved: boolean;
  readonly onRestart: () => void;
}) {
  if (!moved) return null;
  return (
    <Callout
      inline
      tone="warning"
      actions={
        <Button size="sm" variant="ghost" onClick={onRestart}>
          Reload
        </Button>
      }
    >
      This changed while you were editing. Reload to discard your edits and start again.
    </Callout>
  );
}
