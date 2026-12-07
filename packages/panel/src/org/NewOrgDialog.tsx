import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useCreateOrg } from "../api/orgAdmin.ts";
import { Field, Input } from "../ui/Field.tsx";
import { budgetOf, UNLIMITED_DRAFT, type BudgetDraft } from "./budget.ts";
import { BudgetFields } from "./BudgetFields.tsx";
import { FormDialog } from "./FormDialog.tsx";

export function NewOrgDialog({
  onCreated,
  onClose,
}: {
  readonly onCreated: (org: Schemas["Organisation"]) => void;
  readonly onClose: () => void;
}) {
  const gate = useCapability({ action: "org.create", targets: {} });
  const create = useCreateOrg();
  const [name, setName] = useState("");
  const [draft, setDraft] = useState<BudgetDraft>(UNLIMITED_DRAFT);
  const budget = budgetOf(draft);
  return (
    <FormDialog
      title="New organisation"
      description="All servers in this organisation share this resource budget. Leave a resource unlimited to rely on individual server and volume limits."
      submitLabel="Create organisation"
      pending={create.isPending}
      ready={name.trim() !== "" && budget !== null}
      error={create.error}
      gate={gate}
      onSubmit={() => {
        if (budget === null) return;
        create.mutate(
          { name: name.trim(), budget },
          {
            onSuccess: (made) => {
              if (made !== undefined && "id" in made) onCreated(made);
              onClose();
            },
          },
        );
      }}
      onClose={onClose}
    >
      <Field label="Name">
        {(id) => (
          <Input
            id={id}
            value={name}
            placeholder="acme"
            disabled={create.isPending}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
      <BudgetFields draft={draft} onChange={setDraft} />
    </FormDialog>
  );
}
