import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  integrationsQuery,
  useCreateIntegration,
  useDeleteIntegration,
  useUpdateIntegration,
} from "../api/orgAdmin.ts";
import { ProblemError } from "../api/problem.ts";
import { useEdit } from "../api/seen.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu } from "../ui/Menu.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { FormDialog } from "./FormDialog.tsx";
import {
  blankDraft,
  createOf,
  type Draft,
  draftOf,
  draftProblems,
  isReady,
  isUnencrypted,
  type Kind,
  MAX_ACCESS_KEY_ID,
  MAX_ADDRESS,
  MAX_NAME,
  MAX_SECRET,
  MAX_USERNAME,
  updateOf,
} from "./integrationDraft.ts";
import { PLANNED, type Provider, PROVIDERS, providerState } from "./providers.ts";

type Integration = Schemas["Integration"];

const KIND_LABELS: Readonly<Record<Kind, string>> = {
  cloudflare: "Cloudflare DNS",
  git: "Git",
  s3: "S3 storage",
  registry: "Image registry",
};

const CREATABLE: ReadonlyArray<Kind> = ["cloudflare", "git", "s3", "registry"];

interface KindCopy {
  readonly description: string;
  readonly address: { readonly label: string; readonly hint: string; readonly placeholder: string };
  readonly secret: { readonly label: string; readonly create: string; readonly keep: string };
  readonly sealed: string;
  readonly missing: string;
  readonly addSecret: string;
  readonly removed: string;
  /** What to do when removal is refused because something still uses it. */
  readonly inUse: string;
}

const COPY: Readonly<Record<Kind, KindCopy>> = {
  cloudflare: {
    description:
      "Issue TLS certificates for domains in this zone through Cloudflare DNS, wildcards included, and let alloco keep their DNS records.",
    address: {
      label: "Zone",
      hint: "The one DNS zone this API token can edit, such as example.com.",
      placeholder: "example.com",
    },
    secret: {
      label: "API token",
      keep: "Leave blank to keep the current token.",
      create:
        "A Cloudflare API token with two permissions on this zone only: Zone:Read and DNS:Edit. alloco checks it with Cloudflare when you save, then stores it encrypted and never shows it again.",
    },
    sealed: "Token stored",
    missing: "Missing token. alloco cannot manage DNS for this zone.",
    addSecret: "Add token",
    removed:
      "The stored token will be permanently deleted, and alloco will no longer issue certificates or keep DNS records in this zone. Removal is blocked while any domain or domain name still uses it.",
    inUse:
      "First, in each server's Network tab, set its domains in this zone to no integration (or release them) and remove its domain names. The records alloco created go on their own shortly after.",
  },
  git: {
    description: "Fetch private repositories under this URL prefix during builds.",
    address: {
      label: "Address",
      hint: "Base https:// URL prefix for repositories accessible with this token.",
      placeholder: "https://github.com/your-org",
    },
    secret: {
      label: "Access token",
      keep: "Leave blank to keep the current token.",
      create:
        "A read-only access token for these repositories, or username:token where the host needs a username (GitLab: oauth2:token). Stored encrypted on the node and never shown again.",
    },
    sealed: "Token stored",
    missing: "Missing token. Builds cannot fetch private repositories.",
    addSecret: "Add token",
    removed:
      "The stored token will be permanently deleted, and builds will no longer be able to fetch private repositories under this address.",
    inUse: "Remove what uses it first.",
  },
  s3: {
    description:
      "Store volume backups in an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Garage).",
    address: {
      label: "Endpoint",
      hint: "Origin URL without a path. Configure the bucket and prefix on each backup policy.",
      placeholder: "https://s3.eu-west-1.amazonaws.com",
    },
    secret: {
      label: "Secret access key",
      keep: "Leave blank to keep the current secret key.",
      create: "Stored encrypted on the node and never shown again. Used to sign S3 requests.",
    },
    sealed: "Secret key stored",
    missing: "Missing secret key. Backups cannot reach this store.",
    addSecret: "Add secret key",
    removed:
      "The stored secret key will be permanently deleted. Removal is blocked while any backup policy or stored backup references it.",
    inUse: "Point its backup policies at another store and delete the backups kept in it first.",
  },
  registry: {
    description:
      "Pull private images from this registry for this organisation's servers. Credentials are scoped to this organisation and verified against the registry on every pull.",
    address: {
      label: "Registry",
      hint: "Registry host as used in image names, e.g. ghcr.io, registry.example.com:5000, or docker.io for Docker Hub.",
      placeholder: "ghcr.io",
    },
    secret: {
      label: "Access token",
      keep: "Leave blank to keep the current token.",
      create:
        "A read-only access token where the registry offers one. Stored encrypted on the node, sent to Docker only with each pull, and never shown again.",
    },
    sealed: "Token stored",
    missing: "Missing token. Private images from this registry cannot be pulled.",
    addSecret: "Add token",
    removed:
      "The stored token will be permanently deleted. Servers keep running what they pulled, but new deploys and redeploys of private images from this registry will be refused.",
    inUse: "Remove what uses it first.",
  },
};

const problemsOf = (draft: Draft) => draftProblems(draft, COPY[draft.kind].secret.label);

/** The first field problem, shown on the disabled submit button. */
const blockedOf = (draft: Draft) => {
  const problems = problemsOf(draft);
  return problems.username ?? problems.secret;
};

const PLACEHOLDERS: Readonly<Record<Kind, string>> = {
  cloudflare: "Main zone",
  git: "Company repositories",
  s3: "Backups",
  registry: "GitHub Packages",
};

function IntegrationFields({
  draft,
  mode,
  onChange,
}: {
  readonly draft: Draft;
  readonly mode: "create" | "edit";
  readonly onChange: (draft: Draft) => void;
}) {
  const copy = COPY[draft.kind];
  const problems = problemsOf(draft);
  return (
    <>
      <Field label="Name">
        {(id) => (
          <Input
            id={id}
            data-autofocus
            maxLength={MAX_NAME}
            placeholder={PLACEHOLDERS[draft.kind]}
            value={draft.name}
            onChange={(event) => onChange({ ...draft, name: event.target.value })}
          />
        )}
      </Field>
      <Field
        label={copy.address.label}
        hint={
          isUnencrypted(draft) ? (
            <span className="flex items-center gap-1.5 text-warning">
              <Icon name="alert" className="size-3.5 shrink-0" />
              Backups will be transferred unencrypted over HTTP to this endpoint.
            </span>
          ) : (
            copy.address.hint
          )
        }
      >
        {(id, hint) => (
          <Input
            id={id}
            spellCheck={false}
            aria-describedby={hint}
            maxLength={MAX_ADDRESS}
            placeholder={copy.address.placeholder}
            className="font-mono"
            value={draft.address}
            onChange={(event) => onChange({ ...draft, address: event.target.value })}
          />
        )}
      </Field>
      {draft.kind === "s3" ? (
        <Field label="Access key ID" hint="Displayed on the integration to help identify the key.">
          {(id, hint) => (
            <Input
              id={id}
              autoComplete="off"
              aria-describedby={hint}
              maxLength={MAX_ACCESS_KEY_ID}
              className="font-mono"
              value={draft.accessKeyId}
              onChange={(event) => onChange({ ...draft, accessKeyId: event.target.value })}
            />
          )}
        </Field>
      ) : null}
      {draft.kind === "registry" ? (
        <Field label="Username" hint="The account this token belongs to." error={problems.username}>
          {(id, hint) => (
            <Input
              id={id}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={hint}
              maxLength={MAX_USERNAME}
              aria-invalid={problems.username !== null}
              className="font-mono"
              value={draft.username}
              onChange={(event) => onChange({ ...draft, username: event.target.value })}
            />
          )}
        </Field>
      ) : null}
      <Field
        label={mode === "create" ? copy.secret.label : `New ${copy.secret.label.toLowerCase()}`}
        hint={mode === "create" ? copy.secret.create : copy.secret.keep}
        error={problems.secret}
      >
        {(id, hint) => (
          <PasswordInput
            id={id}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={hint}
            maxLength={MAX_SECRET}
            aria-invalid={problems.secret !== null}
            className="font-mono"
            toggleSubject={copy.secret.label.toLowerCase()}
            value={draft.secret}
            onChange={(event) => onChange({ ...draft, secret: event.target.value })}
          />
        )}
      </Field>
    </>
  );
}

function CreateIntegrationDialog({
  org,
  kind,
  onClose,
}: {
  readonly org: string;
  readonly kind: Kind;
  readonly onClose: () => void;
}) {
  const create = useCreateIntegration(org);
  const [draft, setDraft] = useState<Draft>(blankDraft(kind));
  return (
    <FormDialog
      title="Add integration"
      description={COPY[draft.kind].description}
      submitLabel="Add integration"
      pending={create.isPending}
      ready={isReady(draft, "create")}
      blocked={blockedOf(draft)}
      error={create.error}
      onSubmit={() => create.mutate(createOf(draft), { onSuccess: onClose })}
      onClose={onClose}
    >
      <Field label="Type">
        {(id) => (
          <Select
            id={id}
            value={draft.kind}
            options={CREATABLE.map((kind) => ({ value: kind, label: KIND_LABELS[kind] }))}
            onValueChange={(next) => {
              const kind = CREATABLE.find((choice) => choice === next);
              if (kind !== undefined) setDraft({ ...draft, kind });
            }}
          />
        )}
      </Field>
      <IntegrationFields draft={draft} mode="create" onChange={setDraft} />
    </FormDialog>
  );
}

function EditIntegrationDialog({
  org,
  integration,
  onClose,
}: {
  readonly org: string;
  readonly integration: Integration;
  readonly onClose: () => void;
}) {
  const update = useUpdateIntegration(org);
  const edit = useEdit(integration, draftOf);
  return (
    <FormDialog
      title={`Edit ${integration.name}`}
      description={COPY[integration.kind].description}
      submitLabel="Save"
      pending={update.isPending}
      ready={isReady(edit.value, "edit") && !edit.moved}
      blocked={blockedOf(edit.value)}
      error={update.error}
      onSubmit={() =>
        update.mutate(
          { integration: integration.id, update: updateOf(edit.base, edit.value, edit.revision) },
          { onSuccess: onClose },
        )
      }
      onClose={onClose}
    >
      <ChangedSince moved={edit.moved} onRestart={edit.restart} />
      <IntegrationFields draft={edit.value} mode="edit" onChange={edit.set} />
    </FormDialog>
  );
}

function RemoveDialog({
  org,
  integration,
  onClose,
}: {
  readonly org: string;
  readonly integration: Integration;
  readonly onClose: () => void;
}) {
  const remove = useDeleteIntegration(org);
  const inUse = remove.error instanceof ProblemError && remove.error.code === "integration_in_use";
  return (
    <ConfirmDialog
      title={`Remove ${integration.name}?`}
      confirmLabel="Remove"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate(integration.id, { onSuccess: onClose })}
    >
      {COPY[integration.kind].removed}
      {inUse ? <span className="block">{COPY[integration.kind].inUse}</span> : null}
    </ConfirmDialog>
  );
}

const KIND_ICONS: Readonly<Record<Kind, IconName>> = {
  cloudflare: "globe",
  git: "link",
  s3: "archive",
  registry: "package",
};

function IntegrationItem({
  integration,
  gate,
  onEdit,
  onRemove,
}: {
  readonly integration: Integration;
  readonly gate: Capability;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const refused = { disabled: !gate.allowed, reason: gate.reason };
  return (
    <li className="flex items-start gap-3 px-4 py-4">
      <Icon name={KIND_ICONS[integration.kind]} className="mt-0.5 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 text-sm font-medium">
          {integration.name}
          <span className="font-normal text-muted-foreground">{KIND_LABELS[integration.kind]}</span>
        </p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
          <span className="font-mono text-xs break-all">{integration.address}</span>
          {integration.accessKeyId === null ? null : (
            <span className="text-xs">
              Key <span className="font-mono break-all">{integration.accessKeyId}</span>
            </span>
          )}
          {integration.username === null ? null : (
            <span className="text-xs">
              User <span className="font-mono break-all">{integration.username}</span>
            </span>
          )}
          {integration.hasCredential ? (
            <span className="inline-flex items-center gap-1 text-xs">
              <Icon name="lock" className="size-3" />
              {COPY[integration.kind].sealed}
            </span>
          ) : null}
          <span className="inline-flex gap-1 text-xs md:hidden">
            Updated <Time at={integration.updatedAt} />
          </span>
        </p>
        {integration.hasCredential ? null : (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="flex items-center gap-1.5 text-sm text-warning">
              <Icon name="alert" />
              {COPY[integration.kind].missing}
            </span>
            <GatedButton gate={gate} size="xs" variant="outline" onClick={onEdit}>
              {COPY[integration.kind].addSecret}
            </GatedButton>
          </div>
        )}
      </div>
      <span className="flex shrink-0 items-center gap-2">
        <span className="hidden gap-1 text-sm text-muted-foreground md:inline-flex">
          Updated <Time at={integration.updatedAt} />
        </span>
        <Menu
          label={`Actions for ${integration.name}`}
          align="end"
          entries={[
            { key: "edit", label: "Edit", onSelect: onEdit, ...refused },
            { key: "remove", label: "Remove", onSelect: onRemove, danger: true, ...refused },
          ]}
        />
      </span>
    </li>
  );
}

type Asking =
  | { readonly kind: "create"; readonly provider: Kind }
  | { readonly kind: "edit" | "remove"; readonly integration: string };

/** Resolves the open dialog by ID against the live list so SSE updates reach open edits and trigger stale-edit notices. */
function AskDialog({
  org,
  asking,
  list,
  onClose,
}: {
  readonly org: string;
  readonly asking: Asking;
  readonly list: ReadonlyArray<Integration> | undefined;
  readonly onClose: () => void;
}) {
  if (asking.kind === "create") {
    return <CreateIntegrationDialog org={org} kind={asking.provider} onClose={onClose} />;
  }
  const integration = list?.find((each) => each.id === asking.integration);
  if (integration === undefined) return null;
  return asking.kind === "edit" ? (
    <EditIntegrationDialog org={org} integration={integration} onClose={onClose} />
  ) : (
    <RemoveDialog org={org} integration={integration} onClose={onClose} />
  );
}

function ProviderCard({
  provider,
  list,
  gate,
  onConnect,
}: {
  readonly provider: Provider;
  readonly list: ReadonlyArray<Integration> | undefined;
  readonly gate: Capability;
  readonly onConnect: () => void;
}) {
  const state = list === undefined ? null : providerState(provider, list);
  return (
    <section
      aria-label={provider.name}
      className="flex min-h-36 flex-col gap-3 rounded-xl bg-card p-4 ring-1 ring-foreground/10"
    >
      <span className="flex size-8 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <Icon name={KIND_ICONS[provider.kind]} />
      </span>
      <div className="min-w-0">
        <h3 className="truncate text-sm font-medium">{provider.name}</h3>
        <p className="truncate text-xs text-muted-foreground">{provider.purpose}</p>
      </div>
      <div className="mt-auto flex min-h-7 items-center gap-2 text-xs">
        {state === null ? null : (
          <>
            <StatusDot tone={state.tone} />
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{state.label}</span>
            <GatedButton gate={gate} size="xs" variant="outline" onClick={onConnect}>
              {state.connected === 0 ? "Connect" : "Add"}
            </GatedButton>
          </>
        )}
      </div>
    </section>
  );
}

function PlannedCard({ name, purpose }: { readonly name: string; readonly purpose: string }) {
  return (
    <section
      aria-label={`${name}, planned`}
      className="flex min-h-36 flex-col gap-3 rounded-xl border border-dashed p-4 text-muted-foreground"
    >
      <div className="flex items-start justify-between gap-2">
        <span className="flex size-8 items-center justify-center rounded-md bg-muted/50">
          <Icon name="key" />
        </span>
        <Badge tone="outline">Planned</Badge>
      </div>
      <div className="min-w-0">
        <h3 className="truncate text-sm font-medium">{name}</h3>
        <p className="truncate text-xs">{purpose}</p>
      </div>
      <p className="mt-auto flex min-h-7 items-center text-xs">Not available yet</p>
    </section>
  );
}

export function IntegrationsTab({ org }: { readonly org: string }) {
  const integrations = useQuery(integrationsQuery(org));
  const gate = useCapability({ action: "network.write", targets: { scope: `org:${org}` } });
  const [asking, setAsking] = useState<Asking | null>(null);
  const list = integrations.data?.integrations;
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {PROVIDERS.map((provider) => (
          <ProviderCard
            key={provider.kind}
            provider={provider}
            list={list}
            gate={gate}
            onConnect={() => setAsking({ kind: "create", provider: provider.kind })}
          />
        ))}
        {PLANNED.map((planned) => (
          <PlannedCard key={planned.name} name={planned.name} purpose={planned.purpose} />
        ))}
      </div>
      <Card>
        <CardHeader
          title="Integrations"
          count={list?.length}
          stack
          description="Connect external services for DNS, Git builds, backups, and private images. Credentials are stored encrypted and never shown again."
          actions={
            <GatedButton
              gate={gate}
              size="sm"
              variant="outline"
              onClick={() => setAsking({ kind: "create", provider: "cloudflare" })}
            >
              <Icon name="plus" />
              Add integration
            </GatedButton>
          }
        />
        <Loaded query={integrations} className="m-4">
          {({ integrations: loaded }) =>
            loaded.length === 0 ? (
              <EmptyState icon="globe" title="No integrations yet">
                Standard domains can still use HTTP certificates, while wildcard domains require
                Cloudflare DNS. Builds fetch only public repositories until you add Git, backups
                remain local until you add S3 storage, and servers pull only public images until you
                add an image registry.
              </EmptyState>
            ) : (
              <ul className="divide-y divide-border/60">
                {loaded.map((integration) => (
                  <IntegrationItem
                    key={integration.id}
                    integration={integration}
                    gate={gate}
                    onEdit={() => setAsking({ kind: "edit", integration: integration.id })}
                    onRemove={() => setAsking({ kind: "remove", integration: integration.id })}
                  />
                ))}
              </ul>
            )
          }
        </Loaded>
        {asking === null ? null : (
          <AskDialog org={org} asking={asking} list={list} onClose={() => setAsking(null)} />
        )}
      </Card>
    </>
  );
}
