import { useState, type ReactNode } from "react";

import { BottomSheet, SheetBody, usePhoneSheet } from "./BottomSheet.tsx";
import { Button } from "./Button.tsx";
import { Dialog } from "./Dialog.tsx";
import { useFocusAfter } from "./frozen.ts";

interface FormSurfaceProps {
  readonly title: string;
  readonly description?: ReactNode;
  readonly side?: "center" | "wide";
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly action: ReactNode;
  readonly children: ReactNode;
}

/** What is typed while the form is sent would be lost once it lands. */
export function Frozen({ pending, children }: Pick<FormSurfaceProps, "pending" | "children">) {
  useFocusAfter(pending);
  return (
    <div className="contents" inert={pending}>
      {children}
    </div>
  );
}

function FormSheet({ title, description, pending, onClose, action, children }: FormSurfaceProps) {
  const [open, setOpen] = useState(true);
  return (
    <BottomSheet
      title={title}
      open={open}
      onClose={() => setOpen(false)}
      afterClose={onClose}
      dismissible={!pending}
      closeLabel="Cancel"
    >
      <SheetBody description={description}>
        <Frozen pending={pending}>{children}</Frozen>
      </SheetBody>
      <div
        data-slot="form-actions"
        className="shrink-0 border-t px-4 pt-3 phone-sheet-bottom tight:not-focus-within:hidden [&_button]:min-h-11 [&_button]:w-full [&>[data-slot=tooltip-trigger]]:w-full"
      >
        {action}
      </div>
    </BottomSheet>
  );
}

/** Forms share a single submit action. Phone sheets have one dismiss control in the header. */
export function FormSurface(props: FormSurfaceProps) {
  const { pending, onClose, action, side = "center", title, description, children } = props;
  if (usePhoneSheet(true).phone) return <FormSheet {...props} />;
  return (
    <Dialog
      open
      dismissible={!pending}
      onClose={onClose}
      title={title}
      description={description}
      side={side}
      footer={
        <>
          <Button variant="ghost" className="touch-target" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          {action}
        </>
      }
    >
      <Frozen pending={pending}>{children}</Frozen>
    </Dialog>
  );
}
