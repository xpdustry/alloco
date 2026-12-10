import { DnsWarnings } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { type Capability, deniedBecause } from "../api/capabilities.ts";
import { portsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import {
  domainsQuery,
  useClaimDomain,
  useReleaseDomain,
  useRetryDomain,
  useUpdateDomain,
} from "../api/network.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Table, TableDetail, Td, Tr } from "../ui/DataTable.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Pills } from "../ui/Pills.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { DomainChip } from "./Addresses.tsx";
import { ApprovalHint } from "./ApprovalHint.tsx";
import {
  addressRecords,
  claimOf,
  claimProblem,
  type DomainDraft,
  domainRecords,
  domainUpdateOf,
  draftOfDomain,
  isWildcard,
  normalHostname,
  settle,
} from "./dns.ts";
import {
  CheckOption,
  choicesFor,
  type Cloudflare,
  HostnameField,
  IntegrationPicker,
  NoCloudflare,
  useCloudflare,
} from "./DnsFields.tsx";
import { DnsRecordList, useNodeAddresses } from "./DnsRecordList.tsx";
import { DomainDiagnostics } from "./DomainDiagnostics.tsx";
import { DomainRoutingFields } from "./DomainRouting.tsx";
import {
  directAddress,
  directProblem,
  type DomainFacts,
  factsOf,
  hasDetail,
  introOf,
  type Keeper,
  keeperOf,
  type Target,
  targetsOf,
} from "./domains.ts";
import { routingDraftOf, routingProblem, routingUpdateOf } from "./routing.ts";

type Unit = Schemas["Unit"];
type Domain = Schemas["Domain"];
type UnitPort = Schemas["UnitPort"];

const BLANK: DomainDraft = {
  integration: "",
  provisionDns: false,
  proxied: false,
  originLock: false,
};

/** Integration, record keeping, proxy and origin lock: what an HTTP claim and its edit share. */
function DomainSettings({
  hostname,
  draft,
  cloudflare,
  keep,
  error,
  onChange,
}: {
  readonly hostname: string;
  readonly draft: DomainDraft;
  readonly cloudflare: Cloudflare;
  readonly keep: string | null;
  readonly error: string | null;
  readonly onChange: (draft: DomainDraft) => void;
}) {
  const choices = choicesFor(cloudflare, hostname, keep);
  const none = cloudflare.integrations !== null && cloudflare.integrations.length === 0;
  const wildcard = isWildcard(hostname);
  const hint =
    hostname !== "" && choices.length === 0
      ? `No Cloudflare zone of this organisation holds ${hostname}.`
      : wildcard
        ? "Wildcard domains need one: their certificate is issued through Cloudflare DNS."
        : "With one, the certificate is issued through Cloudflare DNS instead of over HTTP.";
  return (
    <>
      {none && keep === null ? (
        <NoCloudflare
          cloudflare={cloudflare}
          then="you add the DNS records yourself at your provider"
        />
      ) : cloudflare.integrations === null && keep === null ? null : (
        <IntegrationPicker
          choices={choices}
          value={draft.integration}
          none="None (HTTP validation)"
          hint={hint}
          error={error}
          onChange={(integration) => onChange({ ...draft, integration })}
        />
      )}
      {draft.integration === "" ? null : (
        <>
          <CheckOption
            label="Create the DNS records for me"
            checked={draft.provisionDns}
            onChange={(provisionDns) => onChange({ ...draft, provisionDns })}
          >
            alloco adds the A, AAAA and verification records at Cloudflare, keeps them pointed at
            this node, and deletes them when the domain goes. It never touches records it did not
            create.
          </CheckOption>
          {draft.provisionDns ? (
            <div className="pl-6">
              <CheckOption
                label="Proxy through Cloudflare (orange cloud)"
                checked={draft.proxied}
                onChange={(proxied) => onChange({ ...draft, proxied })}
              >
                Visitors connect to Cloudflare, which forwards them here and hides this node's
                address.
              </CheckOption>
            </div>
          ) : null}
        </>
      )}
      <CheckOption
        label="Only allow traffic from Cloudflare (origin lock)"
        checked={draft.originLock}
        onChange={(originLock) => onChange({ ...draft, originLock })}
      >
        Refuses visitors who reach this node directly. Turn it on only when the domain is proxied
        through Cloudflare.
      </CheckOption>
    </>
  );
}

const KEEPERS = [
  { value: "cloudflare", label: "Cloudflare keeps the records" },
  { value: "manual", label: "I add them myself" },
] as const;

const zoneHint = (hostname: string, held: boolean) =>
  hostname !== "" && !held
    ? `No Cloudflare zone of this organisation holds ${hostname}.`
    : "alloco creates DNS-only A and AAAA records (grey cloud) in this zone, keeps them pointed at this node, and deletes them with the domain.";

function ManualRecords({
  hostname,
  hostPort,
}: {
  readonly hostname: string;
  readonly hostPort: number;
}) {
  const { node, addresses } = useNodeAddresses();
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-muted-foreground">
        Create these records at your DNS provider, with its proxy (if it has one) off. Players then
        connect to{" "}
        <span className="font-mono break-all text-foreground">
          {directAddress(hostname, hostPort)}
        </span>
        .
      </p>
      <DnsRecordList records={addressRecords(hostname, addresses)} node={node} />
    </div>
  );
}

/** Who keeps a TCP/UDP port's records: alloco through Cloudflare, or whoever reads them here. */
function DirectOptions({
  hostname,
  hostPort,
  cloudflare,
  keeper,
  integration,
  onKeeper,
  onIntegration,
}: {
  readonly hostname: string;
  readonly hostPort: number;
  readonly cloudflare: Cloudflare;
  readonly keeper: Keeper;
  readonly integration: string | undefined;
  readonly onKeeper: (keeper: Keeper) => void;
  readonly onIntegration: (integration: string) => void;
}) {
  const choices = choicesFor(cloudflare, hostname, null);
  const offered = cloudflare.integrations;
  return (
    <>
      {offered === null ? null : offered.length === 0 ? (
        <NoCloudflare cloudflare={cloudflare} then="you add the records yourself" />
      ) : (
        <Pills
          label="Who keeps the DNS records"
          value={keeper}
          choices={KEEPERS}
          onChange={onKeeper}
        />
      )}
      {keeper === "cloudflare" ? (
        <IntegrationPicker
          choices={choices}
          value={integration ?? ""}
          hint={zoneHint(hostname, choices.length > 0)}
          onChange={onIntegration}
        />
      ) : directProblem(hostname) === null ? (
        <ManualRecords hostname={hostname} hostPort={hostPort} />
      ) : null}
    </>
  );
}

const claimDescription = (target: Target | undefined, keeper: Keeper, provisionDns: boolean) => {
  if (target?.kind === "direct") {
    return keeper === "cloudflare"
      ? `alloco keeps the name's records at Cloudflare, pointed at this node. Players connect to it on port ${target.hostPort}.`
      : `Point the name at this node at your DNS provider; alloco creates and tracks nothing for it. Players connect to it on port ${target.hostPort}.`;
  }
  return provisionDns
    ? "alloco creates the domain's DNS records at Cloudflare. The TLS certificate is issued once they resolve."
    : "Point your domain's DNS to this node and add the verification TXT record. The TLS certificate is issued once both resolve.";
};

function ClaimFooter({
  manual,
  ready,
  blocked,
  pending,
  onClaim,
  onClose,
}: {
  readonly manual: boolean;
  readonly ready: boolean;
  /** Why a claim that is otherwise ready cannot be sent, shown on the disabled button. */
  readonly blocked: string | null;
  readonly pending: boolean;
  readonly onClaim: () => void;
  readonly onClose: () => void;
}) {
  if (manual) {
    return (
      <Button variant="default" onClick={onClose}>
        Done
      </Button>
    );
  }
  return (
    <>
      <Button variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      <GatedButton
        gate={{ allowed: blocked === null, reason: blocked }}
        variant="default"
        disabled={!ready}
        loading={pending}
        onClick={onClaim}
      >
        Claim
      </GatedButton>
    </>
  );
}

/** A TCP/UDP port's claim that Cloudflare keeps needs a zone holding the name. */
const zoneBlocker = (direct: Target | null, zone: string | undefined, hostname: string) =>
  direct !== null && zone === undefined
    ? `No Cloudflare zone of this organisation holds ${hostname}. Choose "I add them myself" to keep its records yourself.`
    : null;

function ClaimDomain({
  unit,
  cloudflare,
  targets,
  onClose,
}: {
  readonly unit: Unit;
  readonly cloudflare: Cloudflare;
  readonly targets: ReadonlyArray<Target>;
  readonly onClose: () => void;
}) {
  const claim = useClaimDomain(unit.id);
  const [typed, setTyped] = useState("");
  const [port, setPort] = useState("");
  const [picked, setPicked] = useState(BLANK);
  const [chosen, setChosen] = useState<Keeper | null>(null);
  const [integration, setIntegration] = useState("");
  const hostname = normalHostname(typed);
  const target = targets.find((each) => each.portId === port) ?? targets[0];
  const direct = target?.kind === "direct" ? target : null;
  const choices = choicesFor(cloudflare, hostname, null);
  const draft = settle(
    picked,
    choices.map((choice) => choice.value),
  );
  const keeper = keeperOf(cloudflare.integrations?.length ?? null, chosen);
  const zone = (choices.find((choice) => choice.value === integration) ?? choices[0])?.value;
  const problem = direct === null ? claimProblem(hostname, draft) : directProblem(hostname);
  const said = problem === "" ? null : problem;
  const atPicker =
    direct === null &&
    said !== null &&
    isWildcard(hostname) &&
    (cloudflare.integrations ?? []).length > 0;
  const send = () => {
    if (target === undefined) return;
    if (direct === null) {
      claim.mutate(claimOf(hostname, target.portId, draft), { onSuccess: onClose });
    } else if (zone !== undefined) {
      claim.mutate(
        { portId: direct.portId, hostname, dnsIntegrationId: zone },
        { onSuccess: onClose },
      );
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title="Claim domain"
      description={claimDescription(target, keeper, draft.provisionDns)}
      footer={
        <ClaimFooter
          manual={direct !== null && keeper === "manual"}
          ready={problem === null && target !== undefined}
          blocked={problem === null ? zoneBlocker(direct, zone, hostname) : null}
          pending={claim.isPending}
          onClaim={send}
          onClose={onClose}
        />
      }
    >
      <div className="grid gap-4">
        <Field label="Port">
          {(id) => (
            <Select
              id={id}
              value={target?.portId ?? ""}
              options={targets.map((each) => ({ value: each.portId, label: each.label }))}
              onValueChange={setPort}
            />
          )}
        </Field>
        <HostnameField
          placeholder={direct === null ? "map.example.org" : "play.example.org"}
          error={atPicker ? null : said}
          value={typed}
          onChange={setTyped}
        />
        {direct === null ? (
          <>
            <ApprovalHint org={cloudflare.org} hostname={hostname} />
            <DomainSettings
              hostname={hostname}
              draft={draft}
              cloudflare={cloudflare}
              keep={null}
              error={atPicker ? said : null}
              onChange={setPicked}
            />
          </>
        ) : (
          <DirectOptions
            hostname={hostname}
            hostPort={direct.hostPort}
            cloudflare={cloudflare}
            keeper={keeper}
            integration={zone}
            onKeeper={setChosen}
            onIntegration={setIntegration}
          />
        )}
      </div>
      <ProblemBanner className="mt-4" error={claim.error} />
    </Dialog>
  );
}

function EditFooter({
  ready,
  pending,
  onSave,
  onClose,
}: {
  readonly ready: boolean;
  readonly pending: boolean;
  readonly onSave: () => void;
  readonly onClose: () => void;
}) {
  return (
    <>
      <Button variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      <Button variant="default" disabled={!ready} loading={pending} onClick={onSave}>
        Save
      </Button>
    </>
  );
}

function EditHttpDomain({
  unit,
  cloudflare,
  domain,
  onClose,
}: {
  readonly unit: Unit;
  readonly cloudflare: Cloudflare;
  readonly domain: Schemas["HttpDomain"];
  readonly onClose: () => void;
}) {
  const update = useUpdateDomain(unit.id);
  const [picked, setPicked] = useState(() => draftOfDomain(domain));
  const [routing, setRouting] = useState(() => routingDraftOf(domain));
  const choices = choicesFor(cloudflare, domain.hostname, domain.dnsIntegrationId);
  const draft = settle(
    picked,
    choices.map((choice) => choice.value),
  );
  const problem = claimProblem(domain.hostname, draft);
  const routingSaid = routingProblem(domain.hostname, routing);
  const routingChanges = routingUpdateOf(domain, routing);
  const changes = { ...domainUpdateOf(domain, draft), ...routingChanges };
  // A kept redirect stored under older rules shows its problem without blocking other edits.
  const routingBlocks = routingSaid !== null && Object.keys(routingChanges).length > 0;
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Edit ${domain.hostname}`}
      description="How this domain's certificate is issued, who keeps its DNS records, who may reach it, and where its requests go."
      footer={
        <EditFooter
          ready={problem === null && !routingBlocks && Object.keys(changes).length > 0}
          pending={update.isPending}
          onSave={() =>
            update.mutate({ domainId: domain.id, update: changes }, { onSuccess: onClose })
          }
          onClose={onClose}
        />
      }
    >
      <div className="grid gap-4">
        <DomainSettings
          hostname={domain.hostname}
          draft={draft}
          cloudflare={cloudflare}
          keep={domain.dnsIntegrationId}
          error={problem === "" ? null : problem}
          onChange={setPicked}
        />
        {domain.provisionDns && !draft.provisionDns ? (
          <p role="status" className="text-xs text-warning">
            alloco will delete the DNS records it created for {domain.hostname}. Add your own
            records before saving so the site stays reachable.
          </p>
        ) : null}
        <DomainRoutingFields
          unit={unit}
          domain={domain}
          draft={routing}
          problem={routingSaid}
          onChange={setRouting}
        />
      </div>
      <ProblemBanner className="mt-4" error={update.error} />
    </Dialog>
  );
}

function EditDirectDomain({
  unit,
  cloudflare,
  domain,
  onClose,
}: {
  readonly unit: Unit;
  readonly cloudflare: Cloudflare;
  readonly domain: Schemas["DirectDomain"];
  readonly onClose: () => void;
}) {
  const update = useUpdateDomain(unit.id);
  const [integration, setIntegration] = useState(domain.dnsIntegrationId);
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Edit ${domain.hostname}`}
      description="Cloudflare integration managing DNS records for this domain."
      footer={
        <EditFooter
          ready={integration !== domain.dnsIntegrationId}
          pending={update.isPending}
          onSave={() =>
            update.mutate(
              { domainId: domain.id, update: { dnsIntegrationId: integration } },
              { onSuccess: onClose },
            )
          }
          onClose={onClose}
        />
      }
    >
      <IntegrationPicker
        choices={choicesFor(cloudflare, domain.hostname, domain.dnsIntegrationId)}
        value={integration}
        hint="alloco moves the DNS records to the selected integration's zone."
        onChange={setIntegration}
      />
      <ProblemBanner className="mt-4" error={update.error} />
    </Dialog>
  );
}

function DomainActions({
  unit,
  domain,
  check,
  write,
  editable,
  onEdit,
  onReleased,
}: {
  readonly unit: Unit;
  readonly domain: Domain;
  readonly check: DomainFacts["check"];
  readonly write: Capability;
  readonly editable: boolean;
  readonly onEdit: () => void;
  readonly onReleased: () => void;
}) {
  const release = useReleaseDomain(unit.id);
  const retry = useRetryDomain(unit.id);
  const busy = release.isPending || retry.isPending;
  return (
    <div className="flex justify-end gap-1">
      {check === null ? null : (
        <GatedButton
          gate={write}
          size="sm"
          loading={retry.isPending}
          disabled={busy}
          onClick={() => retry.mutate(domain.id)}
        >
          {check}
        </GatedButton>
      )}
      {editable ? (
        <GatedButton
          gate={write}
          size="icon-sm"
          variant="ghost"
          aria-label={`Edit ${domain.hostname}`}
          disabled={busy}
          onClick={onEdit}
        >
          <Icon name="edit" />
        </GatedButton>
      ) : null}
      <GatedButton
        gate={write}
        size="icon-sm"
        variant="ghost"
        aria-label={`Release ${domain.hostname}`}
        loading={release.isPending}
        disabled={busy}
        onClick={() => void release.mutateAsync(domain.id).then(onReleased, () => undefined)}
      >
        <Icon name="trash" />
      </GatedButton>
    </div>
  );
}

function RecordsCell({ facts }: { readonly facts: DomainFacts }) {
  if (facts.records === null) {
    return <span className="text-xs text-muted-foreground">Manual</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <Badge tone={facts.records.tone}>{facts.records.label}</Badge>
      {facts.proxied ? <span className="text-xs text-muted-foreground">Proxied</span> : null}
    </span>
  );
}

function CertificateCell({ facts }: { readonly facts: DomainFacts }) {
  return typeof facts.certificate === "string" ? (
    <span className="text-xs whitespace-nowrap text-muted-foreground">{facts.certificate}</span>
  ) : (
    <Badge tone={facts.certificate.tone}>{facts.certificate.label}</Badge>
  );
}

function DomainDetail({ domain, facts }: { readonly domain: Domain; readonly facts: DomainFacts }) {
  const { node, addresses } = useNodeAddresses();
  return (
    <div className="flex flex-col gap-2">
      {facts.problem === null ? null : (
        <p className="text-xs break-words text-destructive-foreground">{facts.problem}</p>
      )}
      {facts.warning === null ? null : (
        <p className="text-xs break-words text-warning">
          Since <Time at={facts.warning.since} />: {facts.warning.detail}
          {facts.warning.detail === DnsWarnings.NOT_POINTING
            ? null
            : " The site stays up meanwhile."}
        </p>
      )}
      {facts.manual && domain.kind === "http" ? (
        <>
          <p className="text-xs text-muted-foreground">
            Add these records at your DNS provider. The TXT record proves the domain is yours: until
            it resolves, someone else can claim it.
          </p>
          <DnsRecordList records={domainRecords(domain, addresses)} node={node} />
        </>
      ) : null}
    </div>
  );
}

const SHOWN_PATHS = 2;

/** What the domain does besides proxying every path to its own port. */
function RoutingNote({ domain }: { readonly domain: Schemas["HttpDomain"] }) {
  const paths = domain.routes.map((route) => route.path);
  const hidden = paths.length - SHOWN_PATHS;
  const said =
    domain.redirect !== null
      ? `Redirects (${domain.redirect.status}) to ${domain.redirect.to}`
      : paths.length > 0
        ? `${paths.length} path ${paths.length === 1 ? "route" : "routes"}: ${paths.slice(0, SHOWN_PATHS).join(", ")}${hidden > 0 ? ` +${hidden} more` : ""}`
        : null;
  return said === null ? null : (
    <Tooltip
      content={domain.redirect === null ? paths.join(", ") : domain.redirect.to}
      className="mt-1.5 mb-1.5 flex max-w-72 items-center gap-1 text-xs text-muted-foreground sm:max-w-96"
    >
      <Icon name="link" className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{said}</span>
    </Tooltip>
  );
}

function DomainRow({
  unit,
  org,
  domain,
  ports,
  write,
  editable,
  onEdit,
  onReleased,
}: {
  readonly unit: Unit;
  readonly org: string | undefined;
  readonly domain: Domain;
  readonly ports: ReadonlyArray<UnitPort>;
  readonly write: Capability;
  readonly editable: boolean;
  readonly onEdit: () => void;
  readonly onReleased: () => void;
}) {
  const facts = factsOf(domain, ports);
  const http = domain.kind === "http" ? domain : null;
  const detail = hasDetail(facts) || http !== null;
  return (
    <>
      <Tr className={detail ? "border-b-0" : undefined}>
        <Td className="min-w-60">
          <DomainChip hostname={domain.hostname} />
          {http === null ? null : <RoutingNote domain={http} />}
        </Td>
        <Td>
          <CertificateCell facts={facts} />
        </Td>
        <Td>
          <RecordsCell facts={facts} />
        </Td>
        <Td className="text-xs whitespace-nowrap text-muted-foreground">{facts.access}</Td>
        <Td>
          <DomainActions
            unit={unit}
            domain={domain}
            check={http === null ? facts.check : null}
            write={write}
            editable={editable}
            onEdit={onEdit}
            onReleased={onReleased}
          />
        </Td>
      </Tr>
      {detail ? (
        <TableDetail columns={5} className="pb-3">
          <div className="flex flex-col gap-3">
            {hasDetail(facts) ? <DomainDetail domain={domain} facts={facts} /> : null}
            {http === null ? null : (
              <DomainDiagnostics
                unit={unit.id}
                org={org}
                domain={http}
                manual={facts.manual}
                write={write}
              />
            )}
          </div>
        </TableDetail>
      ) : null}
    </>
  );
}

/** A direct domain only takes another integration, so editing one needs a second to pick. */
const editableBy = (cloudflare: Cloudflare) => (domain: Domain) =>
  domain.kind === "http" ||
  choicesFor(cloudflare, domain.hostname, domain.dnsIntegrationId).length > 1;

function EditDomain({
  unit,
  cloudflare,
  domain,
  onClose,
}: {
  readonly unit: Unit;
  readonly cloudflare: Cloudflare;
  readonly domain: Domain;
  readonly onClose: () => void;
}) {
  return domain.kind === "http" ? (
    <EditHttpDomain unit={unit} cloudflare={cloudflare} domain={domain} onClose={onClose} />
  ) : (
    <EditDirectDomain unit={unit} cloudflare={cloudflare} domain={domain} onClose={onClose} />
  );
}

export function DomainsCard({
  unit,
  org,
  write,
}: {
  readonly unit: Unit;
  readonly org: string | undefined;
  readonly write: Capability;
}) {
  const domains = useQuery(domainsQuery(unit.id));
  const ports = useQuery(portsQuery(unit.id));
  const cloudflare = useCloudflare(org);
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- the Ports card above says when ports could not load; until then nothing can be claimed.
  const list = ports.data?.ports ?? [];
  const targets = targetsOf(list);
  const intro = introOf(list);
  const [claiming, setClaiming] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const claimId = useId();
  const canClaim =
    ports.data === undefined || intro.blocked === null ? write : deniedBecause(intro.blocked);
  const editable = editableBy(cloudflare);
  const edited = domains.data?.domains.find((domain) => domain.id === editing);
  return (
    <Card>
      <CardHeader
        title="Domains"
        description={ports.data === undefined ? undefined : intro.description}
        actions={
          <GatedButton
            id={claimId}
            gate={canClaim}
            size="sm"
            disabled={targets.length === 0}
            onClick={() => setClaiming(true)}
          >
            <Icon name="globe" />
            Claim domain
          </GatedButton>
        }
      />
      <Loaded query={domains} className="m-4">
        {({ domains: claimed }) =>
          claimed.length === 0 ? (
            <EmptyState icon="globe" title="No domains yet">
              {ports.data === undefined ? undefined : intro.empty}
            </EmptyState>
          ) : (
            <Table
              columns={[
                "Hostname",
                claimed.some((domain) => domain.kind === "direct") ? "Connection" : "Certificate",
                "DNS records",
                "Access",
                { label: "Actions", hidden: true },
              ]}
            >
              {claimed.map((domain) => (
                <DomainRow
                  key={domain.id}
                  unit={unit}
                  org={org}
                  domain={domain}
                  ports={list}
                  write={write}
                  editable={editable(domain)}
                  onEdit={() => setEditing(domain.id)}
                  onReleased={() => document.getElementById(claimId)?.focus()}
                />
              ))}
            </Table>
          )
        }
      </Loaded>
      {claiming && targets.length > 0 ? (
        <ClaimDomain
          unit={unit}
          cloudflare={cloudflare}
          targets={targets}
          onClose={() => setClaiming(false)}
        />
      ) : null}
      {edited === undefined ? null : (
        <EditDomain
          unit={unit}
          cloudflare={cloudflare}
          domain={edited}
          onClose={() => setEditing(null)}
        />
      )}
    </Card>
  );
}
