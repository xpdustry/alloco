import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";

export function DiscardDialog({
  path,
  onKeep,
  onDiscard,
}: {
  readonly path: string;
  readonly onKeep: () => void;
  readonly onDiscard: () => void;
}) {
  return (
    <ConfirmDialog
      title="Discard unsaved changes?"
      confirmLabel="Discard changes"
      cancelLabel="Keep editing"
      pending={false}
      onConfirm={onDiscard}
      onClose={onKeep}
    >
      <p>
        {path === "" ? (
          "This file has not been saved."
        ) : (
          <>
            Your changes to <span className="font-mono text-foreground">{path}</span> have not been
            saved.
          </>
        )}
      </p>
    </ConfirmDialog>
  );
}
