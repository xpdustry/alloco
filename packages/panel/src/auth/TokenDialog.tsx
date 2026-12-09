import { useId, useState, type ReactNode } from "react";

import { useMintToken, useUpdateToken } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { CopyButton } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { GrantRows, LevelGrantRows } from "./GrantRows.tsx";
import {
  draftOf,
  type GrantDraft,
  grantsOf,
  grantsReady,
  isLevelGrant,
  type LevelGrant,
  sameGrants,
  sortGrants,
} from "./grants.ts";
import { useGrantDirectory, useGrantFits } from "./useGrantDirectory.ts";

const EXPIRIES = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "never", label: "Never" },
] as const;

type Expiry = (typeof EXPIRIES)[number]["value"];

const DAY_MS = 86_400_000;

const VIEWER_ROLE = "rol_00000000000000000000000003";

const expiresAtOf = (expiry: Expiry) =>
  expiry === "never"
    ? {}
    : { expiresAt: new Date(Date.now() + Number(expiry) * DAY_MS).toISOString() };

const secretOf = (created: Schemas["AgentTokenCreated"] | undefined) => created?.secret ?? null;

function ActsOn({
  label = "Roles",
  hint = "Assign a role for each scope. You can only grant permissions you have yourself.",
  children,
}: {
  readonly label?: string;
  readonly hint?: string;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="flex flex-col gap-1.5">
      <span id={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </span>
      {children}
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

function TokenForm({
  title,
  description,
  submitLabel,
  pending,
  ready,
  error,
  name,
  onName,
  onSubmit,
  onClose,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly submitLabel: string;
  readonly pending: boolean;
  readonly ready: boolean;
  readonly error: unknown;
  readonly name: string;
  readonly onName: (name: string) => void;
  readonly onSubmit: () => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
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
          <Button variant="default" loading={pending} disabled={!ready} onClick={onSubmit}>
            {submitLabel}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <Field label="Name">
          {(id) => (
            <Input
              id={id}
              value={name}
              placeholder="Deploy bot"
              disabled={pending}
              onChange={(event) => onName(event.target.value)}
            />
          )}
        </Field>
        {children}
        <ProblemBanner error={error} />
      </div>
    </Dialog>
  );
}

function MintForm({
  org,
  onMinted,
  onClose,
}: {
  readonly org: string | null;
  readonly onMinted: (secret: string | null) => void;
  readonly onClose: () => void;
}) {
  const directory = useGrantDirectory();
  const mint = useMintToken();
  const [name, setName] = useState("");
  const [rows, setRows] = useState<ReadonlyArray<GrantDraft>>(() => [
    org === null ? draftOf() : draftOf({ scope: `org:${org}`, roleId: VIEWER_ROLE }),
  ]);
  const [expiry, setExpiry] = useState<Expiry>("30");
  const fits = useGrantFits(directory, rows, null);
  return (
    <TokenForm
      title="New agent token"
      description="Agents can do only what their permissions allow, and never more than you can."
      submitLabel="Create token"
      pending={mint.isPending}
      ready={name.trim() !== "" && grantsReady(rows, fits)}
      error={mint.error}
      name={name}
      onName={setName}
      onSubmit={() =>
        mint.mutate(
          { name: name.trim(), grants: grantsOf(rows), ...expiresAtOf(expiry) },
          { onSuccess: (created) => onMinted(secretOf(created)) },
        )
      }
      onClose={onClose}
    >
      <ActsOn>
        <GrantRows
          directory={directory}
          rows={rows}
          fits={fits}
          disabled={mint.isPending}
          onChange={setRows}
        />
      </ActsOn>
      <Field label="Expiration">
        {(id) => (
          <Select
            id={id}
            value={expiry}
            options={EXPIRIES}
            disabled={mint.isPending}
            onValueChange={(next) => {
              const picked = EXPIRIES.find((each) => each.value === next);
              if (picked !== undefined) setExpiry(picked.value);
            }}
          />
        )}
      </Field>
    </TokenForm>
  );
}

function MintedDialog({
  secret,
  onClose,
}: {
  readonly secret: string;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open
      onClose={onClose}
      title="Token created"
      dismissible={false}
      footer={
        <Button variant="default" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="flex flex-col gap-2">
        <p className="text-sm">
          Copy this token now. For security, it is only shown once and cannot be retrieved later.
        </p>
        <div className="flex items-center gap-2 rounded-md border border-border bg-background p-2">
          <code className="min-w-0 flex-1 font-mono text-xs break-all select-all">{secret}</code>
          <CopyButton text={secret} what="Token">
            Copy
          </CopyButton>
        </div>
      </div>
    </Dialog>
  );
}

export function MintTokenDialog({
  org,
  onClose,
}: {
  readonly org: string | null;
  readonly onClose: () => void;
}) {
  const [secret, setSecret] = useState<string | null>(null);
  return secret === null ? (
    <MintForm
      org={org}
      onMinted={(minted) => (minted === null ? onClose() : setSecret(minted))}
      onClose={onClose}
    />
  ) : (
    <MintedDialog secret={secret} onClose={onClose} />
  );
}

export function EditTokenDialog({
  token,
  onClose,
}: {
  readonly token: Schemas["AgentToken"];
  readonly onClose: () => void;
}) {
  const directory = useGrantDirectory();
  const update = useUpdateToken();
  const [name, setName] = useState(token.name);
  const [rows, setRows] = useState<ReadonlyArray<GrantDraft>>(() =>
    sortGrants(
      directory.places,
      token.grants.flatMap((grant) => ("roleId" in grant ? [grant] : [])),
    ).map((grant) => draftOf(grant)),
  );
  const [levels, setLevels] = useState<ReadonlyArray<LevelGrant>>(() =>
    sortGrants(directory.places, token.grants.filter(isLevelGrant)),
  );
  const fits = useGrantFits(directory, rows, token.id);
  const renamed = name.trim() !== token.name;
  const regranted = !sameGrants([...rows, ...levels], token.grants);
  return (
    <TokenForm
      title={`Edit ${token.name}`}
      description="The token secret stays the same, so existing clients will keep working with the updated permissions."
      submitLabel="Save"
      pending={update.isPending}
      ready={
        name.trim() !== "" &&
        (renamed || regranted) &&
        (!regranted || grantsReady(rows, fits, { allowNone: true }))
      }
      error={update.error}
      name={name}
      onName={setName}
      onSubmit={() =>
        update.mutate(
          {
            tokenId: token.id,
            update: {
              ...(renamed ? { name: name.trim() } : {}),
              ...(regranted ? { grants: [...grantsOf(rows), ...levels] } : {}),
            },
          },
          { onSuccess: onClose },
        )
      }
      onClose={onClose}
    >
      <ActsOn>
        <GrantRows
          directory={directory}
          rows={rows}
          fits={fits}
          disabled={update.isPending}
          allowNone
          onChange={setRows}
        />
      </ActsOn>
      {levels.length === 0 ? null : (
        <ActsOn
          label="Single permissions"
          hint="Added one by one from links you confirmed. Remove any the token no longer needs."
        >
          <LevelGrantRows
            directory={directory}
            grants={levels}
            disabled={update.isPending}
            onChange={setLevels}
          />
        </ActsOn>
      )}
    </TokenForm>
  );
}
