import { useEffect, useId, useRef, type ReactNode } from "react";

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
  gate = OPEN,
  blocked = null,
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
  /** Why the form cannot be submitted yet, shown on the submit button; a denied `gate` wins. */
  readonly blocked?: string | null;
  readonly side?: "center" | "wide";
  readonly onSubmit: () => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const formId = useId();
  const problem = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- scrolls the banner's DOM node into view: on a phone the fields push a new refusal below the fold
  useEffect(() => {
    if (error !== null && error !== undefined) {
      problem.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [error]);
  const submit = gate.allowed && blocked !== null ? { allowed: false, reason: blocked } : gate;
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
          <Button variant="ghost" className="touch-target" disabled={pending} onClick={close}>
            Cancel
          </Button>
          <GatedButton
            className="touch-target max-sm:w-full"
            gate={submit}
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
        className="grid grid-cols-1 gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && submit.allowed) onSubmit();
        }}
      >
        {children}
        <div ref={problem} className="empty:hidden">
          <ProblemBanner error={error} />
        </div>
      </form>
    </Dialog>
  );
}
