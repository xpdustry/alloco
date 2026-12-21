import { useQueries, useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useSetPanelHostname } from "../api/node.ts";
import { integrationsQuery } from "../api/orgAdmin.ts";
import { same } from "../api/seen.ts";
import { Input, Select } from "../ui/Field.tsx";
import { FieldRow } from "../ui/FieldRow.tsx";
import { SettingsForm } from "../ui/SettingsForm.tsx";
import { SettingsGroup } from "../ui/SettingsGroup.tsx";
import { Switch } from "../ui/shadcn/switch.tsx";
import { cloudflareOf, inZone, isHostname, normalHostname } from "../units/dns.ts";

const NONE = "none";

interface Choice {
  readonly value: string;
  readonly label: string;
}

interface Zones {
  /** Cloudflare integrations whose zone holds the hostname, from the organisations read so far. */
  readonly choices: ReadonlyArray<Choice>;
  readonly loading: boolean;
  /** Organisations whose integrations could not be read. */
  readonly failed: ReadonlyArray<string>;
}

/** Every organisation's Cloudflare integrations whose zone holds `hostname`, as far as they answered. */
const useZones = (hostname: string): Zones => {
  const orgs = useQuery(orgsQuery);
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- loading and failure are read from `orgs` below and shown in the hint; the picker offers what did answer.
  const listed = orgs.data?.organisations ?? [];
  const lists = useQueries({
    queries: listed.map((org) => ({
      ...integrationsQuery(org.id),
      enabled: hostname !== "",
    })),
  });
  const choices: Array<Choice> = [];
  const failed: Array<string> = orgs.isError ? ["the organisations"] : [];
  let loading = orgs.isPending;
  for (const [index, org] of listed.entries()) {
    const list = lists[index];
    if (list?.data === undefined) {
      if (list?.isError === true) failed.push(org.name);
      else loading = true;
      continue;
    }
    for (const integration of cloudflareOf(list.data.integrations)) {
      if (!inZone(hostname, integration.address)) continue;
      choices.push({
        value: integration.id,
        label: `${integration.name} (${integration.address}, ${org.name})`,
      });
    }
  }
  return { choices, loading, failed };
};

const zoneHint = (hostname: string, zones: Zones): ReactNode => (
  <>
    {zones.choices.length > 0 ? (
      "With one, the panel's certificate is issued through Cloudflare DNS, so the panel can sit behind Cloudflare's proxy."
    ) : zones.loading ? (
      "Looking for Cloudflare zones that hold this hostname…"
    ) : zones.failed.length > 0 ? null : (
      <>
        No organisation's Cloudflare zone holds <span className="break-all">{hostname}</span>, so
        its certificate is issued over HTTP.
      </>
    )}
    {zones.failed.length === 0 ? null : (
      <span className="block text-warning-foreground">
        Could not read the integrations of {zones.failed.join(", ")}: their zones are not offered.
      </span>
    )}
  </>
);

const zoneOptions = (zones: Zones, integration: string) => {
  const known = zones.choices.some((choice) => choice.value === integration);
  const complete = !zones.loading && zones.failed.length === 0;
  // An integration whose zone no longer holds the hostname cannot issue for it; one not read yet stays.
  const chosen = known || !complete ? integration : "";
  const choices =
    chosen === "" || known
      ? zones.choices
      : [...zones.choices, { value: chosen, label: "Current integration" }];
  return { chosen, choices };
};

interface Draft {
  readonly hostname: string;
  readonly integration: string;
  readonly originLock: boolean;
}

const draftOf = (gateway: Schemas["GatewayStatus"]): Draft => ({
  hostname: gateway.panelHostname ?? "",
  integration: gateway.panelDnsIntegrationId ?? "",
  originLock: gateway.panelOriginLock,
});

/** The panel's hostname, and how its certificate is issued and who may reach it. */
export function PanelHostname({ gateway }: { readonly gateway: Schemas["GatewayStatus"] }) {
  const save = useSetPanelHostname();
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const live = draftOf(gateway);
  // The address has no revision, so an edit keeps what it began from to notice a change.
  const [held, setHeld] = useState<{ readonly base: Draft; readonly value: Draft } | null>(null);
  const { hostname, integration, originLock } = held?.value ?? live;
  const set = (patch: Partial<Draft>) =>
    setHeld({ base: held?.base ?? live, value: { hostname, integration, originLock, ...patch } });
  const restart = () => setHeld(null);
  const typed = normalHostname(hostname);
  const problem =
    typed === "" || isHostname(typed, false)
      ? null
      : "Use a full hostname, such as panel.example.org.";
  // Zones, the picker and the lock follow only a hostname the node could take.
  const next = problem === null ? typed : "";
  const zones = useZones(next);
  const { chosen, choices } = zoneOptions(zones, integration);
  const body: Schemas["PanelHostname"] =
    next === ""
      ? { hostname: null }
      : { hostname: next, dnsIntegrationId: chosen === "" ? null : chosen, originLock };
  const unchanged =
    body.hostname === gateway.panelHostname &&
    (body.hostname === null ||
      (body.dnsIntegrationId === gateway.panelDnsIntegrationId &&
        body.originLock === gateway.panelOriginLock));
  const dirty = held !== null && (problem !== null || !unchanged);
  return (
    <SettingsGroup title="Panel address">
      <SettingsForm
        name="Panel address"
        dirty={dirty}
        problem={problem}
        moved={dirty && !same(held.base, live)}
        save={save}
        onSave={() => save.mutateAsync(body, { onSuccess: restart })}
        onReset={restart}
      >
        <FieldRow
          label="Panel hostname"
          description="Must not be claimed by a server. Leave blank to serve the panel on loopback only. No server can claim an address the panel left for 30 days."
          error={problem}
        >
          {(id, describedBy) => (
            <Input
              id={id}
              className="font-mono"
              placeholder="panel.example.org"
              disabled={!gate.allowed}
              aria-describedby={describedBy}
              aria-invalid={problem !== null || undefined}
              autoComplete="off"
              spellCheck={false}
              value={hostname}
              onChange={(event) => set({ hostname: event.target.value })}
            />
          )}
        </FieldRow>
        {next === "" ? null : (
          <>
            <FieldRow label="Cloudflare integration" description={zoneHint(next, zones)}>
              {(id, describedBy) => (
                <Select
                  id={id}
                  aria-describedby={describedBy}
                  disabled={!gate.allowed}
                  value={chosen === "" ? NONE : chosen}
                  options={[{ value: NONE, label: "None (HTTP validation)" }, ...choices]}
                  onValueChange={(picked) => set({ integration: picked === NONE ? "" : picked })}
                />
              )}
            </FieldRow>
            <FieldRow
              inline
              label="Only allow traffic from Cloudflare (origin lock)"
              description="Refuses everyone who reaches the panel at this hostname directly, you included. Turn it on only once the hostname is proxied through Cloudflare."
            >
              {(id, describedBy) => (
                <Switch
                  id={id}
                  aria-describedby={describedBy}
                  disabled={!gate.allowed}
                  checked={originLock}
                  onCheckedChange={(checked) => set({ originLock: checked })}
                />
              )}
            </FieldRow>
          </>
        )}
      </SettingsForm>
    </SettingsGroup>
  );
}
