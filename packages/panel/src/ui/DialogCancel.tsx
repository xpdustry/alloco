import { createContext, use } from "react";

import { Button } from "./Button.tsx";

/** Whether a dialog is drawn as a phone's sheet. */
export const InSheet = createContext(false);

/** A dialog's way out in its footer. A phone's sheet has one dismiss control, in its header. */
export function DialogCancel({
  disabled = false,
  onClick,
  children = "Cancel",
}: {
  readonly disabled?: boolean;
  readonly onClick: () => void;
  readonly children?: string;
}) {
  if (use(InSheet)) return null;
  return (
    <Button variant="ghost" className="touch-target" disabled={disabled} onClick={onClick}>
      {children}
    </Button>
  );
}
