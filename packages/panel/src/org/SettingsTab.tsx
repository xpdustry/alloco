import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useDeleteOrg, useRenameOrg } from "../api/orgAdmin.ts";
import { useEdit } from "../api/seen.ts";
import { BackupPolicies } from "../backups/Policies.tsx";
import { navigate } from "../navigation/router.ts";
import { announce } from "../ui/Announcer.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableId } from "../ui/CopyButton.tsx";
import { Input } from "../ui/Field.tsx";
import { FieldRow } from "../ui/FieldRow.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { SettingsGroup } from "../ui/SettingsGroup.tsx";
import { Time } from "../ui/Time.tsx";
import { useUnsaved } from "../ui/UnsavedPill.tsx";
import { ApprovedDomainsCard } from "./ApprovedDomainsCard.tsx";
import { DomainVerificationCard } from "./DomainVerificationCard.tsx";
import { RecipePolicyCard } from "./RecipePolicy.tsx";

type Organisation = Schemas["Organisation"];

const MAX_NAME = 64;

const nameOf = (organisation: Organisation) => organisation.name;

function NameGroup({ organisation }: { readonly organisation: Organisation }) {
  const gate = useCapability({ action: "org.update", targets: { org: organisation.id } });
  const rename = useRenameOrg(organisation.id);
  const edit = useEdit(organisation, nameOf);
  const name = edit.value;
  const trimmed = name.trim();
  const changed =
    gate.allowed &&
    trimmed !== "" &&
    trimmed !== edit.base.name &&
    trimmed.length <= MAX_NAME &&
    !edit.moved;
  const save = () => {
    if (changed) {
      rename.mutate({ name: trimmed, revision: edit.revision }, { onSuccess: edit.restart });
    }
  };
  const reset = () => {
    edit.restart();
    rename.reset();
  };
  const { onInput } = useUnsaved({
    dirty: trimmed !== edit.base.name,
    save,
    reset,
    saving: rename.isPending,
    blocked: !changed,
  });
  return (
    <SettingsGroup title="Organisation">
      <form
        onInput={onInput}
        onSubmit={(event) => {
          event.preventDefault();
          // The row shows the problem as it happens; Enter is when to say it out loud.
          if (trimmed === "") announce("Enter a name.");
          save();
        }}
      >
        <FieldRow
          label="Name"
          description="Shown to members and in invites."
          error={trimmed === "" ? "Enter a name." : null}
        >
          {(id, describedBy) => (
            <Input
              id={id}
              maxLength={MAX_NAME}
              aria-describedby={describedBy}
              aria-invalid={trimmed === ""}
              disabled={!gate.allowed || rename.isPending}
              value={name}
              onChange={(event) => edit.set(event.target.value)}
            />
          )}
        </FieldRow>
        <FieldRow label="ID" description="Use it in the CLI and API.">
          <span className="min-w-0 font-mono text-xs">
            <CopyableId id={organisation.id} what="Organisation ID" />
          </span>
        </FieldRow>
        <FieldRow label="Created">
          <span className="text-sm text-muted-foreground">
            <Time at={organisation.createdAt} />
          </span>
        </FieldRow>
        <div className="flex flex-col gap-3 border-t px-4 pt-3 pb-4 empty:hidden">
          <ChangedSince moved={edit.moved} onRestart={reset} />
          <ProblemBanner error={rename.error} />
        </div>
      </form>
    </SettingsGroup>
  );
}

function DeleteGroup({ organisation }: { readonly organisation: Organisation }) {
  const gate = useCapability({ action: "org.delete", targets: { org: organisation.id } });
  // A rename left unsaved has nothing left to save into.
  const remove = useDeleteOrg(organisation.id, () => navigate("/", { unguarded: true }));
  const [asking, setAsking] = useState(false);
  if (gate.state === "denied") return null;
  return (
    <SettingsGroup tone="danger">
      <FieldRow
        label={`Delete ${organisation.name}`}
        description="Only available once all projects have been removed. Deletes all members, roles, invites, shares, and port ranges."
      >
        <GatedButton gate={gate} variant="destructive" onClick={() => setAsking(true)}>
          <Icon name="trash" />
          Delete organisation
        </GatedButton>
      </FieldRow>
      {asking ? (
        <ConfirmDialog
          title={`Delete ${organisation.name}?`}
          confirmLabel={`Delete ${organisation.name}`}
          typeToConfirm={organisation.name}
          pending={remove.isPending}
          error={remove.error}
          onClose={() => setAsking(false)}
          onConfirm={() => remove.mutate(undefined, { onSuccess: () => setAsking(false) })}
        >
          <p>Every member loses access, and its settings are deleted.</p>
          <p className="font-medium text-foreground">This cannot be undone.</p>
        </ConfirmDialog>
      ) : null}
    </SettingsGroup>
  );
}

export function SettingsTab({ organisation }: { readonly organisation: Organisation }) {
  return (
    <div className="@container flex flex-col gap-2 desk:gap-5">
      <div className="grid grid-cols-1 gap-2 @3xl:grid-cols-2 desk:gap-5">
        <NameGroup organisation={organisation} />
        <RecipePolicyCard organisation={organisation} />
        <DomainVerificationCard org={organisation.id} />
        <ApprovedDomainsCard org={organisation.id} />
      </div>
      <BackupPolicies org={organisation.id} />
      <DeleteGroup organisation={organisation} />
    </div>
  );
}
