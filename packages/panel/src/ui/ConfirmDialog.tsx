import { useId, useState, type ReactNode } from "react";

import { Button } from "./Button.tsx";
import { CopyValue } from "./CopyValue.tsx";
import { Input } from "./Field.tsx";
import { holdTop } from "./holdTop.ts";
import { ProblemBanner } from "./ProblemBanner.tsx";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./shadcn/alert-dialog.tsx";

export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  cancelLabel = "Cancel",
  pending,
  confirmDisabled = false,
  typeToConfirm,
  error,
  onConfirm,
  onClose,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly pending: boolean;
  readonly confirmDisabled?: boolean;
  /** A name the person types before confirming, for what cannot be undone. */
  readonly typeToConfirm?: string;
  readonly error?: unknown;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}) {
  const typedId = useId();
  const [typed, setTyped] = useState("");
  const unconfirmed = typeToConfirm !== undefined && typed !== typeToConfirm;
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <AlertDialogContent ref={holdTop} className="transition-none">
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">{title}</AlertDialogTitle>
          <AlertDialogDescription render={<div />} className="flex flex-col gap-3 wrap-anywhere">
            {children}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {typeToConfirm === undefined ? null : (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={typedId} className="text-sm text-muted-foreground">
              Type{" "}
              <CopyValue
                text={typeToConfirm}
                what="Name"
                long="wrap"
                className="mx-0 text-foreground"
              />{" "}
              to confirm
            </label>
            <Input
              id={typedId}
              aria-label={`Type ${typeToConfirm} to confirm`}
              autoComplete="off"
              spellCheck={false}
              disabled={pending}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
        )}
        <ProblemBanner error={error} />
        <AlertDialogFooter>
          <Button disabled={pending} onClick={onClose}>
            {cancelLabel}
          </Button>
          <Button
            variant="destructive"
            loading={pending}
            disabled={confirmDisabled || unconfirmed}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
