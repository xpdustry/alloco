import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  integrationsQuery,
  useCreateIntegration,
  useDeleteIntegration,
  useTestIntegration,
  useUpdateIntegration,
} from "../api/orgAdmin.ts";
import { ProblemError } from "../api/problem.ts";
import { useEdit } from "../api/seen.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { type Brand, BrandIcon, brandTitle } from "../ui/BrandIcons.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Checkbox, Field, Input, Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { brandOf, PROVIDER_BRANDS } from "./brands.ts";
import { FormDialog } from "./FormDialog.tsx";
import { allOf } from "./gates.ts";
import {
  blankDraft,
  createOf,
  type Draft,
  draftOf,
  draftProblems,
  isChanged,
  isReady,
  isUnencrypted,
  type Kind,
  lowerFirst,
  MAX_ACCESS_KEY_ID,
  MAX_ADDRESS,
  MAX_NAME,
  MAX_SECRET,
  MAX_USERNAME,
  updateOf,
} from "./integrationDraft.ts";
import { type Provider, PROVIDERS, providerState } from "./providers.ts";

type Integration = Schemas["Integration"];

const KIND_LABELS: Readonly<Record<Kind, string>> = {
  cloudflare: "Cloudflare DNS",
  git: "Git",
  s3: "S3 storage",
  registry: "Image registry",
  discord: "Discord",
};

const CREATABLE: ReadonlyArray<Kind> = ["cloudflare", "git", "s3", "registry", "discord"];

interface KindCopy {
  readonly description: string;
  readonly address: { readonly label: string; readonly hint: string; readonly placeholder: string };
  readonly secret: { readonly label: string; readonly create: string; readonly keep: string };
  readonly missing: string;
  readonly addSecret: string;
  readonly removed: string;
  /** What to do when removal is refused because something still uses it. */
  readonly inUse: string;
}

const COPY: Readonly<Record<Kind, KindCopy>> = {
  cloudflare: {
    description: "Manage DNS records and issue certificates, including wildcards.",
    address: {
      label: "Zone",
      hint: "Use the zone name, without a protocol or path.",
      placeholder: "example.com",
    },
    secret: {
      label: "API token",
      keep: "Leave blank to keep the current token.",
      create: "Grant Zone Read and DNS Edit for this zone. Alloco checks the token when you save.",
    },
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
        "Use a read-only token. If the host needs a username, enter username:token. For GitLab use oauth2:token.",
    },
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
      create: "Use the secret paired with the access key ID.",
    },
    missing: "Missing secret key. Backups cannot reach this store.",
    addSecret: "Add secret key",
    removed:
      "The stored secret key will be permanently deleted. Removal is blocked while any backup policy or stored backup references it.",
    inUse: "Point its backup policies at another store and delete the backups kept in it first.",
  },
  registry: {
    description: "Pull private images for servers in this organisation.",
    address: {
      label: "Registry",
      hint: "Registry host as used in image names, e.g. ghcr.io, registry.example.com:5000, or docker.io for Docker Hub.",
      placeholder: "ghcr.io",
    },
    secret: {
      label: "Access token",
      keep: "Leave blank to keep the current token.",
      create: "Use a read-only token with permission to pull images.",
    },
    missing: "Missing token. Private images from this registry cannot be pulled.",
    addSecret: "Add token",
    removed:
      "The stored token will be permanently deleted. Servers keep running what they pulled, but new deploys and redeploys of private images from this registry will be refused.",
    inUse: "Remove what uses it first.",
  },
  discord: {
    description:
      "Post this organisation's problems to a Discord channel, one message each, updated as it changes.",
    address: { label: "Webhook", hint: "", placeholder: "" },
    secret: {
      label: "Webhook URL",
      keep: "Leave blank to keep the current webhook.",
      create:
        "In Discord, open the channel's settings, then Integrations › Webhooks › Copy Webhook URL. Only its ID is shown after saving.",
    },
    missing: "Missing webhook URL. Nothing is posted.",
    addSecret: "Add webhook URL",
    removed:
      "The stored webhook URL will be permanently deleted, and alloco will stop posting to this channel. Messages already posted stay.",
    inUse: "Remove what uses it first.",
  },
};

const problemsOf = (draft: Draft) => draftProblems(draft, COPY[draft.kind].secret.label);

/** The first field problem, shown on the disabled submit button. */
const blockedOf = (draft: Draft) => {
  const problems = problemsOf(draft);
  return problems.username ?? problems.secret ?? problems.pingUsers ?? problems.pingRoles;
};

const PLACEHOLDERS: Readonly<Record<Kind, string>> = {
  cloudflare: "Main zone",
  git: "Company repositories",
  s3: "Backups",
  registry: "GitHub Packages",
  discord: "Alerts channel",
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
      {draft.kind === "discord" ? null : (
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
      )}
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
        label={mode === "create" ? copy.secret.label : `New ${lowerFirst(copy.secret.label)}`}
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
            toggleSubject={lowerFirst(copy.secret.label)}
            value={draft.secret}
            onChange={(event) => onChange({ ...draft, secret: event.target.value })}
          />
        )}
      </Field>
      {draft.kind === "discord" ? (
        <>
          <PingField
            label="Ping people"
            hint="User IDs a new problem pings, separated by commas. In Discord, turn on Developer Mode, then right-click someone › Copy User ID."
            error={problems.pingUsers}
            value={draft.pingUsers}
            onChange={(pingUsers) => onChange({ ...draft, pingUsers })}
          />
          <PingField
            label="Ping roles"
            hint="Role IDs, separated by commas, from the server's settings › Roles › Copy Role ID."
            error={problems.pingRoles}
            value={draft.pingRoles}
            onChange={(pingRoles) => onChange({ ...draft, pingRoles })}
          />
          <DiscordSends draft={draft} onChange={onChange} />
        </>
      ) : null}
    </>
  );
}

function PingField({
  label,
  hint,
  error,
  value,
  onChange,
}: {
  readonly label: string;
  readonly hint: string;
  readonly error: string | null;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Field label={`${label} (optional)`} hint={hint} error={error}>
      {(id, note) => (
        <Input
          id={id}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={note}
          aria-invalid={error !== null}
          className="font-mono"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

/** Problems always go; starts, stops and deploys only when asked for. */
function DiscordSends({
  draft,
  onChange,
}: {
  readonly draft: Draft;
  readonly onChange: (draft: Draft) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1.5 text-xs text-muted-foreground">
        Sends problems as they open and end. Everyone in the channel sees the names of the
        organisation's servers and projects. Also send:
      </legend>
      <Checkbox
        label="Starts and stops"
        checked={draft.startsAndStops}
        onCheckedChange={(checked) => onChange({ ...draft, startsAndStops: checked })}
      />
      <Checkbox
        label="Deploys"
        checked={draft.deploys}
        onCheckedChange={(checked) => onChange({ ...draft, deploys: checked })}
      />
    </fieldset>
  );
}

function CreateIntegrationDialog({
  org,
  kind,
  readsAll,
  onClose,
}: {
  readonly org: string;
  readonly kind: Kind;
  readonly readsAll: Capability;
  readonly onClose: () => void;
}) {
  const create = useCreateIntegration(org);
  const [draft, setDraft] = useState<Draft>(blankDraft(kind));
  return (
    <FormDialog
      title="Add integration"
      description={COPY[draft.kind].description}
      submitLabel="Add integration"
      {...(draft.kind === "discord" ? { gate: readsAll } : {})}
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
              if (kind !== undefined && kind !== draft.kind) setDraft(blankDraft(kind));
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
  readsAll,
  onClose,
}: {
  readonly org: string;
  readonly integration: Integration;
  readonly readsAll: Capability;
  readonly onClose: () => void;
}) {
  const update = useUpdateIntegration(org);
  const edit = useEdit(integration, draftOf);
  const changed = isChanged(edit.base, edit.value);
  const payload = updateOf(edit.base, edit.value, edit.revision);
  // Pointing a Discord webhook or changing what it sends exposes org-wide problems, so the node
  // also requires reading settings on the whole organisation.
  const needsReadsAll =
    integration.kind === "discord" &&
    (payload.credential !== undefined || payload.discord !== undefined);
  return (
    <FormDialog
      title={`Edit ${integration.name}`}
      description={COPY[integration.kind].description}
      submitLabel="Save"
      {...(needsReadsAll ? { gate: readsAll } : {})}
      pending={update.isPending}
      ready={isReady(edit.value, "edit") && changed && !edit.moved}
      blocked={blockedOf(edit.value) ?? (changed ? null : "Nothing changed yet.")}
      error={update.error}
      onSubmit={() =>
        update.mutate({ integration: integration.id, update: payload }, { onSuccess: onClose })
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
  discord: "bell",
};

const LIST = new Intl.ListFormat("en", { type: "conjunction" });

const SENDS = (discord: NonNullable<Integration["discord"]>) =>
  LIST.format([
    "problems",
    ...(discord.startsAndStops ? ["starts", "stops"] : []),
    ...(discord.deploys ? ["deploys"] : []),
  ]);

const counted = (count: number, one: string, many: string) =>
  count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];

const PINGED = (discord: NonNullable<Integration["discord"]>) =>
  LIST.format([
    ...counted(discord.pingUsers.length, "person", "people"),
    ...counted(discord.pingRoles.length, "role", "roles"),
  ]);

/** What a Discord webhook sends, and how its last message went. */
function DiscordStatus({
  org,
  integration,
  discord,
  gate,
  replaceGate,
  onEdit,
}: {
  readonly org: string;
  readonly integration: Integration;
  readonly discord: NonNullable<Integration["discord"]>;
  readonly gate: Capability;
  readonly replaceGate: Capability;
  readonly onEdit: () => void;
}) {
  const test = useTestIntegration(org);
  const last = discord.lastDelivery;
  return (
    <div className="mt-2 flex flex-col gap-2 text-sm">
      <span className="text-xs text-muted-foreground">
        Sends {SENDS(discord)}.
        {PINGED(discord) === "" ? null : ` New problems ping ${PINGED(discord)}.`}
      </span>
      {discord.stopped ? (
        <span className="flex items-start gap-1.5 text-warning">
          <Icon name="alert" className="mt-0.5 shrink-0" />
          <span className="min-w-0 wrap-anywhere">
            Stopped. {last?.detail ?? "Discord refused the webhook."} Paste a new URL, or send a
            test once it is fixed in Discord.
          </span>
        </span>
      ) : last === null ? (
        <span className="text-xs text-muted-foreground">Nothing sent yet.</span>
      ) : last.ok ? (
        <span className="inline-flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <Icon name="check" className="size-3.5 text-success" />
          Last message went through <Time at={last.at} />
        </span>
      ) : (
        <span className="flex items-start gap-1.5 text-warning">
          <Icon name="alert" className="mt-0.5 shrink-0" />
          <span className="min-w-0 wrap-anywhere">
            Last message failed <Time at={last.at} />: {last.detail}
          </span>
        </span>
      )}
      <ProblemBanner error={test.error} />
      <span className="flex flex-wrap items-center gap-2">
        <GatedButton
          gate={gate}
          size="xs"
          variant="outline"
          className="pointer-coarse:min-h-11"
          loading={test.isPending}
          onClick={() => test.mutate(integration.id)}
        >
          Send a test
        </GatedButton>
        {discord.stopped ? (
          <GatedButton
            gate={replaceGate}
            size="xs"
            variant="outline"
            className="pointer-coarse:min-h-11"
            onClick={onEdit}
          >
            Replace URL
          </GatedButton>
        ) : null}
      </span>
    </div>
  );
}

/** The service's own mark where it has one, else the kind's icon. */
function KindMark({ kind, brand }: { readonly kind: Kind; readonly brand: Brand | null }) {
  return brand === null ? <Icon name={KIND_ICONS[kind]} /> : <BrandIcon brand={brand} />;
}

function IntegrationItem({
  org,
  integration,
  gate,
  discordGate,
  onEdit,
  onRemove,
}: {
  readonly org: string;
  readonly integration: Integration;
  readonly gate: Capability;
  readonly discordGate: Capability;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const refused = { disabled: !gate.allowed, reason: gate.reason };
  const brand = brandOf(integration.kind, integration.address);
  const kind =
    brand === null || brand === integration.kind
      ? KIND_LABELS[integration.kind]
      : `${KIND_LABELS[integration.kind]}, ${brandTitle(brand)}`;
  return (
    <li
      className={cn(
        "flex items-start gap-3 px-4 py-3",
        (!integration.hasCredential || integration.discord?.stopped === true) && "bg-warning/6",
      )}
    >
      <Tooltip content={kind}>
        <span
          role="img"
          aria-label={kind}
          className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted/50 text-muted-foreground [&_svg]:size-4.5"
        >
          <KindMark kind={integration.kind} brand={brand} />
        </span>
      </Tooltip>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 text-sm font-medium">
          <span className="min-w-0 wrap-anywhere">{integration.name}</span>
        </p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {integration.kind === "discord" ? (
            <span className="text-xs">
              Webhook{" "}
              <CopyableValue
                what="Webhook ID"
                text={integration.address}
                className="pointer-coarse:min-h-9"
              />
            </span>
          ) : (
            <CopyableValue
              what="Integration address"
              text={integration.address}
              className="pointer-coarse:min-h-9"
            />
          )}
          {integration.accessKeyId === null ? null : (
            <span className="text-xs">
              Key <CopyableValue text={integration.accessKeyId} what="Access key ID" />
            </span>
          )}
          {integration.username === null ? null : (
            <span className="text-xs">
              User <CopyableValue text={integration.username} what="Username" />
            </span>
          )}
          <span className="inline-flex gap-1 text-xs md:hidden">
            Updated <Time at={integration.updatedAt} />
          </span>
        </div>
        {integration.hasCredential ? null : (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="flex items-center gap-1.5 text-sm text-warning">
              <Icon name="alert" />
              {COPY[integration.kind].missing}
            </span>
            <GatedButton
              gate={integration.kind === "discord" ? discordGate : gate}
              size="xs"
              variant="outline"
              onClick={onEdit}
            >
              {COPY[integration.kind].addSecret}
            </GatedButton>
          </div>
        )}
        {integration.discord === null || !integration.hasCredential ? null : (
          <DiscordStatus
            org={org}
            integration={integration}
            discord={integration.discord}
            gate={gate}
            replaceGate={discordGate}
            onEdit={onEdit}
          />
        )}
      </div>
      <span className="flex shrink-0 items-center gap-2">
        <span className="hidden gap-1 text-xs text-muted-foreground md:inline-flex">
          Updated <Time at={integration.updatedAt} />
        </span>
        <Menu
          className="pointer-coarse:size-10"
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
  readsAll,
  onClose,
}: {
  readonly org: string;
  readonly asking: Asking;
  readonly list: ReadonlyArray<Integration> | undefined;
  readonly readsAll: Capability;
  readonly onClose: () => void;
}) {
  if (asking.kind === "create") {
    return (
      <CreateIntegrationDialog
        org={org}
        kind={asking.provider}
        readsAll={readsAll}
        onClose={onClose}
      />
    );
  }
  const integration = list?.find((each) => each.id === asking.integration);
  if (integration === undefined) return null;
  return asking.kind === "edit" ? (
    <EditIntegrationDialog
      org={org}
      integration={integration}
      readsAll={readsAll}
      onClose={onClose}
    />
  ) : (
    <RemoveDialog org={org} integration={integration} onClose={onClose} />
  );
}

function ProviderButton({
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
    <Tooltip content={gate.allowed ? provider.purpose : null} className="max-w-full">
      <GatedButton
        className="w-full justify-start pointer-coarse:min-h-11"
        gate={gate}
        size="sm"
        onClick={onConnect}
        aria-label={`Add ${provider.name}`}
        aria-description={state?.label}
      >
        <KindMark kind={provider.kind} brand={PROVIDER_BRANDS[provider.kind]} />
        {provider.name}
        {state?.tone === "warn" ? (
          <Icon name="alert" className="ml-auto text-warning-foreground" />
        ) : null}
      </GatedButton>
    </Tooltip>
  );
}

export function IntegrationsTab({ org }: { readonly org: string }) {
  const integrations = useQuery(integrationsQuery(org));
  const gate = useCapability({ action: "integration.write", targets: { org } });
  const readsAll = useCapability({ action: "config.read", targets: { scope: `org:${org}` } });
  const discordGate = allOf([gate, readsAll]);
  const [asking, setAsking] = useState<Asking | null>(null);
  const list = integrations.data?.integrations;
  return (
    <Card>
      <section
        aria-label="Add integration"
        className="@container flex flex-col gap-2 border-b px-4 py-3"
      >
        <h2 className="text-xs font-medium text-muted-foreground">Add integration</h2>
        <div className="grid grid-cols-2 items-center gap-2 @2xl:flex @2xl:flex-wrap">
          {PROVIDERS.map((provider) => (
            <ProviderButton
              key={provider.kind}
              provider={provider}
              list={list}
              gate={provider.kind === "discord" ? discordGate : gate}
              onConnect={() => setAsking({ kind: "create", provider: provider.kind })}
            />
          ))}
        </div>
      </section>
      <CardHeader title="Integrations" count={list?.length} />
      <Loaded query={integrations} className="m-4">
        {({ integrations: loaded }) =>
          loaded.length === 0 ? (
            <p className="px-4 py-4 text-sm text-muted-foreground">No integrations connected.</p>
          ) : (
            <ul className="divide-y divide-border/60">
              {loaded.map((integration) => (
                <IntegrationItem
                  key={integration.id}
                  org={org}
                  integration={integration}
                  gate={gate}
                  discordGate={discordGate}
                  onEdit={() => setAsking({ kind: "edit", integration: integration.id })}
                  onRemove={() => setAsking({ kind: "remove", integration: integration.id })}
                />
              ))}
            </ul>
          )
        }
      </Loaded>
      {asking === null ? null : (
        <AskDialog
          org={org}
          asking={asking}
          list={list}
          readsAll={readsAll}
          onClose={() => setAsking(null)}
        />
      )}
    </Card>
  );
}
