import { useQuery } from "@tanstack/react-query";
import { useId, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { integrationsQuery } from "../api/orgAdmin.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Checkbox, Field, Input, Select } from "../ui/Field.tsx";
import { cloudflareOf, inZone } from "./dns.ts";

type Integration = Schemas["Integration"];

const NONE = "none";

export interface Cloudflare {
  readonly org: string | undefined;
  /** `null` until known, and for someone who cannot read the organisation's integrations. */
  readonly integrations: ReadonlyArray<Integration> | null;
  readonly mayAdd: boolean;
}

/** The organisation's Cloudflare integrations with a token, read only by someone allowed to. */
export const useCloudflare = (org: string | undefined): Cloudflare => {
  const scope = org === undefined ? null : `org:${org}`;
  const read = useCapability(
    scope === null ? null : { action: "network.read", targets: { scope } },
  );
  const write = useCapability(
    org === undefined ? null : { action: "integration.write", targets: { org } },
  );
  const query = useQuery({ ...integrationsQuery(org ?? ""), enabled: read.allowed });
  return {
    org,
    integrations:
      read.allowed && query.data !== undefined ? cloudflareOf(query.data.integrations) : null,
    mayAdd: write.allowed,
  };
};

/** The integrations whose zone holds `hostname`, keeping `keep` (a claim's current one) offered. */
export const choicesFor = (cloudflare: Cloudflare, hostname: string, keep: string | null) => {
  const all = cloudflare.integrations ?? [];
  const held = all.filter((integration) => inZone(hostname, integration.address));
  const kept =
    keep === null || held.some((integration) => integration.id === keep)
      ? []
      : [all.find((integration) => integration.id === keep) ?? keep];
  return [...held, ...kept].map((choice) =>
    typeof choice === "string"
      ? { value: choice, label: "Current integration" }
      : { value: choice.id, label: `${choice.name} (${choice.address})` },
  );
};

/** One line saying there is no Cloudflare integration, pointing whoever may add one to it. */
export function NoCloudflare({
  cloudflare,
  then,
}: {
  readonly cloudflare: Cloudflare;
  readonly then: string;
}) {
  return (
    <p className="text-xs text-muted-foreground">
      This organisation has no Cloudflare integration, so {then}.{" "}
      {cloudflare.mayAdd && cloudflare.org !== undefined ? (
        <Link
          to={paths.org(cloudflare.org, "integrations")}
          className="rounded-sm font-medium text-foreground underline underline-offset-2 focus-ring"
        >
          Add one in Integrations
        </Link>
      ) : null}
    </p>
  );
}

export function IntegrationPicker({
  choices,
  value,
  none,
  hint,
  error,
  onChange,
}: {
  readonly choices: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly value: string;
  /** What picking none means; leave out where an integration is required. */
  readonly none?: string;
  readonly hint: ReactNode;
  readonly error?: string | null;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Field label="Cloudflare integration" hint={hint} error={error ?? null}>
      {(id, described) => (
        <Select
          id={id}
          aria-describedby={described}
          aria-invalid={error === undefined || error === null ? undefined : true}
          value={value === "" && none !== undefined ? NONE : value}
          placeholder="Pick an integration"
          options={none === undefined ? choices : [{ value: NONE, label: none }, ...choices]}
          onValueChange={(next) => onChange(next === NONE ? "" : next)}
        />
      )}
    </Field>
  );
}

export function HostnameField({
  value,
  placeholder,
  error,
  className,
  onChange,
}: {
  readonly value: string;
  readonly placeholder: string;
  readonly error: string | null;
  readonly className?: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Field label="Hostname" className={className} error={error}>
      {(id, described) => (
        <Input
          id={id}
          aria-describedby={described}
          className="font-mono"
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

/** A checkbox with a note under it saying what turning it on does. */
export function CheckOption({
  label,
  checked,
  disabled = false,
  error = null,
  onChange,
  children,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  /** Shown in place of the note, as the field's error. */
  readonly error?: string | null;
  readonly onChange: (checked: boolean) => void;
  readonly children: ReactNode;
}) {
  const noteId = useId();
  return (
    <div className="flex flex-col gap-1">
      <Checkbox
        label={label}
        checked={checked}
        disabled={disabled}
        aria-describedby={noteId}
        aria-invalid={error !== null || undefined}
        onCheckedChange={(next) => onChange(next)}
      />
      {error === null ? (
        <p id={noteId} className="pl-6 text-xs text-muted-foreground">
          {children}
        </p>
      ) : (
        <p id={noteId} role="alert" className="pl-6 text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
