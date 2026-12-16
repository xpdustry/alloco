import { useQueries, useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useSetPanelHostname } from "../api/node.ts";
import { integrationsQuery } from "../api/orgAdmin.ts";
import { CardBody } from "../ui/Card.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { cloudflareOf, inZone, isHostname, normalHostname } from "../units/dns.ts";
import { CheckOption, IntegrationPicker } from "../units/DnsFields.tsx";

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

/** The panel's hostname, and how its certificate is issued and who may reach it: a card section with its own save row. */
export function PanelHostname({ gateway }: { readonly gateway: Schemas["GatewayStatus"] }) {
  const save = useSetPanelHostname();
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const [hostname, setHostname] = useState(gateway.panelHostname ?? "");
  const [integration, setIntegration] = useState(gateway.panelDnsIntegrationId ?? "");
  const [originLock, setOriginLock] = useState(gateway.panelOriginLock);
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
  return (
    <form
      className="border-t"
      onSubmit={(event) => {
        event.preventDefault();
        if (gate.allowed && problem === null && !unchanged && !save.isPending) save.mutate(body);
      }}
    >
      <CardBody className="flex flex-col gap-3">
        <Field
          label="Panel hostname"
          hint="Must not be claimed by a server. Leave blank to serve the panel on loopback only. No server can claim an address the panel left for 30 days."
          error={problem}
        >
          {(id, hint) => (
            <Input
              id={id}
              className="font-mono"
              placeholder="panel.example.org"
              disabled={!gate.allowed}
              aria-describedby={hint}
              aria-invalid={problem !== null || undefined}
              autoComplete="off"
              spellCheck={false}
              value={hostname}
              onChange={(event) => setHostname(event.target.value)}
            />
          )}
        </Field>
        {next === "" ? null : (
          <IntegrationPicker
            choices={choices}
            value={chosen}
            none="None (HTTP validation)"
            hint={zoneHint(next, zones)}
            onChange={setIntegration}
          />
        )}
        {next === "" ? null : (
          <CheckOption
            label="Only allow traffic from Cloudflare (origin lock)"
            checked={originLock}
            onChange={setOriginLock}
          >
            Refuses everyone who reaches the panel at this hostname directly, you included. Turn it
            on only once the hostname is proxied through Cloudflare.
          </CheckOption>
        )}
        <ProblemBanner error={save.error} />
      </CardBody>
      <div className="flex justify-end border-t bg-muted/30 px-4 py-3">
        <GatedButton
          gate={gate}
          type="submit"
          variant="default"
          loading={save.isPending}
          disabled={unchanged || problem !== null}
        >
          Save
        </GatedButton>
      </div>
    </form>
  );
}
