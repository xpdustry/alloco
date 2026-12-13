import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useDeleteOrg, useRenameOrg } from "../api/orgAdmin.ts";
import { useEdit } from "../api/seen.ts";
import { BackupPolicies } from "../backups/Policies.tsx";
import { navigate } from "../navigation/router.ts";
import { Card, CardBody, CardHeader, Detail } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableId } from "../ui/CopyButton.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time } from "../ui/Time.tsx";
import { ApprovedDomainsCard } from "./ApprovedDomainsCard.tsx";
import { DomainVerificationCard } from "./DomainVerificationCard.tsx";
import { RecipePolicyCard } from "./RecipePolicy.tsx";

type Organisation = Schemas["Organisation"];

const MAX_NAME = 64;

const nameOf = (organisation: Organisation) => organisation.name;

function NameCard({ organisation }: { readonly organisation: Organisation }) {
  const gate = useCapability({ action: "org.update", targets: { org: organisation.id } });
  const rename = useRenameOrg(organisation.id);
  const edit = useEdit(organisation, nameOf);
  const name = edit.value;
  const trimmed = name.trim();
  const changed =
    trimmed !== "" && trimmed !== edit.base.name && trimmed.length <= MAX_NAME && !edit.moved;
  return (
    <Card>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (changed) {
            rename.mutate({ name: trimmed, revision: edit.revision }, { onSuccess: edit.restart });
          }
        }}
      >
        <CardHeader
          title="Organisation"
          actions={
            gate.state === "denied" ? undefined : (
              <GatedButton
                gate={gate}
                type="submit"
                size="sm"
                className="pointer-coarse:min-h-10"
                variant="default"
                loading={rename.isPending}
                disabled={!changed}
              >
                Save
              </GatedButton>
            )
          }
        />
        <CardBody className="flex flex-col gap-3">
          <Field label="Name">
            {(id) => (
              <Input
                id={id}
                maxLength={MAX_NAME}
                disabled={!gate.allowed || rename.isPending}
                value={name}
                onChange={(event) => edit.set(event.target.value)}
              />
            )}
          </Field>
          <ChangedSince moved={edit.moved} onRestart={edit.restart} />
          <ProblemBanner error={rename.error} />
          <dl className="flex min-w-0 flex-wrap items-start justify-between gap-3">
            <Detail label="ID" mono>
              <CopyableId id={organisation.id} what="Organisation ID" />
            </Detail>
            <div className="shrink-0">
              <Detail label="Created">
                <Time at={organisation.createdAt} />
              </Detail>
            </div>
          </dl>
        </CardBody>
      </form>
    </Card>
  );
}

function DeleteCard({ organisation }: { readonly organisation: Organisation }) {
  const gate = useCapability({ action: "org.delete", targets: { org: organisation.id } });
  const remove = useDeleteOrg(organisation.id, () => navigate("/"));
  const [asking, setAsking] = useState(false);
  if (gate.state === "denied") return null;
  return (
    <Card className="ring-destructive/40">
      <CardBody className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium wrap-anywhere">Delete {organisation.name}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Only available once all projects have been removed. Deletes all members, roles, invites,
            shares, and port ranges.
          </p>
        </div>
        <GatedButton gate={gate} variant="destructive" onClick={() => setAsking(true)}>
          <Icon name="trash" />
          Delete organisation
        </GatedButton>
      </CardBody>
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
    </Card>
  );
}

export function SettingsTab({ organisation }: { readonly organisation: Organisation }) {
  return (
    <div className="@container flex flex-col gap-2 md:gap-5">
      <div className="grid grid-cols-1 gap-2 md:gap-5 @3xl:grid-cols-2">
        <NameCard organisation={organisation} />
        <RecipePolicyCard organisation={organisation} />
        <DomainVerificationCard org={organisation.id} />
        <ApprovedDomainsCard org={organisation.id} />
      </div>
      <BackupPolicies org={organisation.id} />
      <DeleteCard organisation={organisation} />
    </div>
  );
}
