import { useId, useState } from "react";

import { Button } from "./Button.tsx";
import { Dialog } from "./Dialog.tsx";
import { Field, Input } from "./Field.tsx";
import { ProblemBanner } from "./ProblemBanner.tsx";

export function NameDialog({
  title,
  description,
  initial,
  submitLabel,
  pending,
  error,
  onSubmit,
  onClose,
}: {
  readonly title: string;
  readonly description?: string | undefined;
  readonly initial: string;
  readonly submitLabel: string;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onSubmit: (name: string) => void;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const [name, setName] = useState(initial);
  const trimmed = name.trim();
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      description={description}
      dismissible={!pending}
      footer={
        <>
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="default"
            type="submit"
            form={formId}
            loading={pending}
            disabled={trimmed === "" || trimmed === initial}
          >
            {submitLabel}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (trimmed !== "") onSubmit(trimmed);
        }}
      >
        <Field label="Name">
          {(id) => (
            <Input
              id={id}
              data-autofocus
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          )}
        </Field>
        <ProblemBanner error={error} />
      </form>
    </Dialog>
  );
}
