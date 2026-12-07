import { useId, type ReactNode } from "react";

import { ALLOWED, type Capability } from "../api/capabilities.ts";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";

const OPEN: Capability = ALLOWED;

export function FormDialog({
  title,
  description,
  submitLabel,
  pending,
  ready,
  error,
  gate,
  side = "center",
  onSubmit,
  onClose,
  children,
}: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly submitLabel: string;
  readonly pending: boolean;
  readonly ready: boolean;
  readonly error: unknown;
  readonly gate?: Capability;
  readonly side?: "center" | "wide";
  readonly onSubmit: () => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const formId = useId();
  const close = () => {
    if (!pending) onClose();
  };
  return (
    <Dialog
      open
      dismissible={!pending}
      onClose={close}
      title={title}
      description={description}
      side={side}
      footer={
        <>
          <Button variant="ghost" disabled={pending} onClick={close}>
            Cancel
          </Button>
          <GatedButton
            gate={gate ?? OPEN}
            variant="default"
            type="submit"
            form={formId}
            loading={pending}
            disabled={!ready}
          >
            {submitLabel}
          </GatedButton>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && (gate?.allowed ?? true)) onSubmit();
        }}
      >
        {children}
        <ProblemBanner error={error} />
      </form>
    </Dialog>
  );
}
