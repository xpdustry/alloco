import { useEffect, useId, useRef, type ReactNode } from "react";

import { ALLOWED, type Capability } from "../api/capabilities.ts";
import { FormSurface } from "../ui/FormSurface.tsx";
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
  confirmClose,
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
  readonly confirmClose?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  const formId = useId();
  const problem = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- scrolls the banner's DOM node into view: on a phone the fields push a new refusal below the fold
  useEffect(() => {
    if (error !== null && error !== undefined) {
      problem.current?.scrollIntoView({ block: "nearest" });
    }
  }, [error]);
  const submit = gate.allowed && blocked !== null ? { allowed: false, reason: blocked } : gate;
  return (
    <FormSurface
      pending={pending}
      onClose={onClose}
      confirmClose={confirmClose}
      title={title}
      description={description}
      side={side}
      action={
        <GatedButton
          className="touch-target"
          gate={submit}
          variant="default"
          type="submit"
          form={formId}
          loading={pending}
          disabled={!ready}
        >
          {submitLabel}
        </GatedButton>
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
    </FormSurface>
  );
}
