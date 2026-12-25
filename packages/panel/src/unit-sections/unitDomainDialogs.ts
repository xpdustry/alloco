import { ApprovedDomains, Catalog, DomainRouting, Gateway } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { makeUnitDialog } from "./makeUnitDialog.ts";
import {
  addressRecords,
  CloudflareZone,
  DnsDraft,
  dnsProblem,
  DomainEditDraft,
  domainEditDraftOf,
  domainUpdateOf,
  hostnameProblem,
  isWildcard,
  NO_DNS,
  normalHostname,
  type RouteDraft,
  routingProblems,
  settledDns,
  zoneChoices,
} from "./unitDomainDraft.ts";
import { directAddress, DomainTarget } from "./unitDomainViews.ts";
import type { FormField } from "./unitFormSpec.ts";
import { ClaimDomain, UpdateDomain } from "./unitNetworkApi.ts";

const NONE = "none";

const ZonesSchema = CloudflareZone.pipe(Schema.Array, Schema.NullOr);

const ClaimDomainSubject = Schema.Struct({
  unit: Catalog.Unit,
  targets: Schema.NonEmptyArray(DomainTarget),
  zones: ZonesSchema,
  approved: Schema.Array(Schema.String),
  addresses: Schema.Array(Schema.String),
});
type ClaimDomainSubject = typeof ClaimDomainSubject.Type;

interface DnsSettings {
  readonly integration: string;
  readonly provisionDns: boolean;
  readonly proxied: boolean;
  readonly originLock: boolean;
}

const zoneHint = (hostname: string, zones: ClaimDomainSubject["zones"], offered: number) => {
  if (zones !== null && zones.length === 0)
    return "This organisation has no Cloudflare integration. You add the DNS records at your provider.";
  if (hostname !== "" && offered === 0)
    return `No Cloudflare zone of this organisation holds ${hostname}.`;
  return isWildcard(hostname)
    ? "A wildcard domain needs an integration. Cloudflare DNS issues its certificate."
    : "With an integration, Cloudflare DNS issues the certificate instead of an HTTP check.";
};

const httpDnsFields = <Draft extends DnsSettings>(options: {
  readonly draft: Draft;
  readonly hostname: string;
  readonly zones: ClaimDomainSubject["zones"];
  readonly current: Gateway.HttpDomain["dnsIntegrationId"];
  readonly set: (change: Partial<DnsSettings>) => Draft;
}): ReadonlyArray<FormField<Draft>> => {
  const { draft, hostname, zones, current, set } = options;
  const choices = zoneChoices(zones, hostname, current);
  const dns = settledDns(draft, choices);
  return [
    {
      kind: "select",
      key: "integration",
      label: "Cloudflare integration",
      hint: zoneHint(hostname, zones, choices.length),
      value: dns.dnsIntegrationId ?? NONE,
      options: [{ value: NONE, label: "None (HTTP validation)" }, ...choices],
      set: (integration) => set({ integration: integration === NONE ? "" : integration }),
    },
    ...(dns.dnsIntegrationId === null
      ? []
      : ([
          {
            kind: "check",
            key: "provision",
            label: "Create the DNS records for me",
            hint: "Alloco adds the A, AAAA and verification records at Cloudflare, keeps them pointed at this node, and deletes them when the domain goes. It never touches records it did not create.",
            checked: dns.provisionDns,
            set: (provisionDns) => set({ provisionDns }),
          },
        ] satisfies ReadonlyArray<FormField<Draft>>)),
    ...(dns.provisionDns
      ? ([
          {
            kind: "check",
            key: "proxied",
            label: "Proxy through Cloudflare (orange cloud)",
            hint: "Visitors connect to Cloudflare, which forwards them here and hides this node's address.",
            checked: dns.proxied,
            set: (proxied) => set({ proxied }),
          },
        ] satisfies ReadonlyArray<FormField<Draft>>)
      : []),
    {
      kind: "check",
      key: "origin-lock",
      label: "Only allow traffic from Cloudflare (origin lock)",
      hint: "This refuses visitors who connect to the node directly. Turn it on only when Cloudflare proxies the domain.",
      checked: dns.originLock,
      set: (originLock) => set({ originLock }),
    },
  ];
};

const ClaimDraft = Schema.Struct({
  portId: Schema.String,
  hostname: Schema.String,
  keeper: Schema.Literals(["cloudflare", "manual"]),
  ...DnsDraft,
});
type ClaimDraft = typeof ClaimDraft.Type;

const EMPTY_CLAIM: ClaimDraft = { portId: "", hostname: "", keeper: "cloudflare", ...NO_DNS };

const targetOf = ({ portId }: ClaimDraft, { targets }: ClaimDomainSubject) =>
  targets.find((target) => target.portId === portId) ?? targets[0];

const keeperOf = ({ keeper }: ClaimDraft, { zones }: ClaimDomainSubject) =>
  zones === null || zones.length === 0 ? "manual" : keeper;

const isKeeper = Schema.is(ClaimDraft.fields.keeper);

const directFields = (
  draft: ClaimDraft,
  subject: ClaimDomainSubject,
  hostPort: number,
): ReadonlyArray<FormField<ClaimDraft>> => {
  const hostname = normalHostname(draft.hostname);
  const choices = zoneChoices(subject.zones, hostname, null);
  const keeper = keeperOf(draft, subject);
  const records = addressRecords(hostname, subject.addresses);
  return [
    ...(subject.zones === null || subject.zones.length === 0
      ? ([
          {
            kind: "note",
            key: "no-zone",
            tone: "info",
            title: "You add the DNS records yourself",
            detail: "Alloco can only manage direct domains through a Cloudflare integration.",
          },
        ] satisfies ReadonlyArray<FormField<ClaimDraft>>)
      : ([
          {
            kind: "select",
            key: "keeper",
            label: "DNS records",
            value: keeper,
            options: [
              { value: "cloudflare", label: "Alloco manages them at Cloudflare" },
              { value: "manual", label: "I add them myself" },
            ],
            set: (next) => (isKeeper(next) ? { ...draft, keeper: next } : draft),
          },
        ] satisfies ReadonlyArray<FormField<ClaimDraft>>)),
    ...(keeper === "cloudflare"
      ? ([
          {
            kind: "select",
            key: "zone",
            label: "Cloudflare integration",
            hint:
              hostname !== "" && choices.length === 0
                ? `No Cloudflare zone of this organisation holds ${hostname}.`
                : "Alloco creates DNS-only A and AAAA records in this zone. It deletes them with the domain.",
            value:
              (choices.find(({ value }) => value === draft.integration) ?? choices[0])?.value ?? "",
            options: choices,
            set: (integration) => ({ ...draft, integration }),
          },
        ] satisfies ReadonlyArray<FormField<ClaimDraft>>)
      : []),
    ...(keeper === "manual" && hostnameProblem(hostname, "direct") === null
      ? ([
          records.length === 0
            ? {
                kind: "note",
                key: "no-address",
                tone: "warning",
                title: "This node has no public address",
                detail: "Ask a node admin to set one. The DNS records point to that address.",
              }
            : {
                kind: "records",
                key: "manual-records",
                title: `Add these records, then connect to ${directAddress(hostname, hostPort)}`,
                records,
              },
        ] satisfies ReadonlyArray<FormField<ClaimDraft>>)
      : []),
  ];
};

/** What the hostname field says. Adding the records yourself is no fault of the hostname. */
const claimError = (draft: ClaimDraft, subject: ClaimDomainSubject) =>
  normalHostname(draft.hostname) === "" ||
  (targetOf(draft, subject).kind !== "http" && keeperOf(draft, subject) === "manual")
    ? null
    : claimProblem(draft, subject);

const claimProblem = (draft: ClaimDraft, subject: ClaimDomainSubject) => {
  const hostname = normalHostname(draft.hostname);
  const target = targetOf(draft, subject);
  const invalid = hostnameProblem(hostname, target.kind);
  if (invalid !== null) return invalid;
  const choices = zoneChoices(subject.zones, hostname, null);
  if (target.kind === "http") return dnsProblem(hostname, settledDns(draft, choices));
  if (keeperOf(draft, subject) === "manual")
    return "Alloco does not track records that you add yourself. Close this dialog once they are in place.";
  return choices.length === 0
    ? `No Cloudflare zone of this organisation holds ${hostname}. You can add the records yourself.`
    : null;
};

const claimPayload = (draft: ClaimDraft, subject: ClaimDomainSubject): Gateway.DomainClaim => {
  const { kind, portId } = targetOf(draft, subject);
  const hostname = normalHostname(draft.hostname);
  const choices = zoneChoices(subject.zones, hostname, null);
  return kind === "direct"
    ? {
        portId,
        hostname,
        dnsIntegrationId:
          (choices.find(({ value }) => value === draft.integration) ?? choices[0])?.value ?? null,
      }
    : { portId, hostname, ...settledDns(draft, choices) };
};

export const { definition: ClaimDomainDialog } = makeUnitDialog({
  name: "ClaimDomainDialog",
  subject: ClaimDomainSubject,
  draft: ClaimDraft,
  title: () => "Claim domain",
  description: () =>
    "Alloco issues the TLS certificate of an HTTP domain once its DNS records point to this node.",
  submitLabel: "Claim",
  words: {
    portId: "port",
    hostname: "hostname",
    keeper: "DNS records",
    integration: "integration",
    provisionDns: "DNS records",
    proxied: "proxy",
    originLock: "origin lock",
  },
  nameOf: ({ unit }) => unit.name,
  revisionOf: () => null,
  freshen: (_, latest) => latest,
  draftOf: () => EMPTY_CLAIM,
  fields: (draft, subject) => {
    const target = targetOf(draft, subject);
    const hostname = normalHostname(draft.hostname);
    const isApproved =
      target.kind === "http" &&
      hostnameProblem(hostname, "http") === null &&
      ApprovedDomains.approving(subject.approved, hostname) !== undefined;
    return [
      {
        kind: "select",
        key: "port",
        label: "Port",
        value: target.portId,
        options: subject.targets.map(({ portId, label }) => ({ value: portId, label })),
        set: (portId) => ({ ...draft, portId }),
      },
      {
        kind: "text",
        key: "hostname",
        label: "Hostname",
        mono: true,
        placeholder: target.kind === "direct" ? "play.example.org" : "map.example.org",
        value: draft.hostname,
        error: claimError(draft, subject),
        set: (typed) => ({ ...draft, hostname: typed }),
      },
      ...(isApproved
        ? ([
            {
              kind: "note",
              key: "approved",
              tone: "success",
              title: "This domain is approved for your organisation",
              detail: "Alloco verifies it immediately.",
            },
          ] satisfies ReadonlyArray<FormField<ClaimDraft>>)
        : []),
      ...(target.kind === "direct"
        ? directFields(draft, subject, target.hostPort)
        : httpDnsFields({
            draft,
            hostname,
            zones: subject.zones,
            current: null,
            set: (change) => ({ ...draft, ...change }),
          })),
    ];
  },
  problemIn: claimProblem,
  submit: (draft, subject) =>
    ClaimDomain.make({ unitId: subject.unit.id, claim: claimPayload(draft, subject) }),
  done: ({ hostname }) => `${normalHostname(hostname)} claimed`,
});

const RouteTarget = Schema.Struct({ value: Schema.String, label: Schema.String });

const EditDomainSubject = Schema.Struct({
  domain: Gateway.HttpDomain,
  zones: ZonesSchema,
  targets: Schema.Array(RouteTarget),
  targetsNote: Schema.NullOr(Schema.String),
});
type EditDomainSubject = typeof EditDomainSubject.Type;

const REDIRECTS = [
  { value: "308", label: "308 Permanent, keeps the request method" },
  { value: "301", label: "301 Permanent, may turn POST into GET" },
  { value: "307", label: "307 Temporary, keeps the request method" },
  { value: "302", label: "302 Temporary, may turn POST into GET" },
];

const isMode = Schema.is(DomainEditDraft.fields.mode);

const routeFields = (
  draft: DomainEditDraft,
  { targets, targetsNote }: EditDomainSubject,
  refused: DomainRouting.Problem | null,
): ReadonlyArray<FormField<DomainEditDraft>> => {
  const { routes } = draft;
  const edit = (key: number, change: Partial<RouteDraft>) => ({
    ...draft,
    routes: routes.map((route) => (route.key === key ? { ...route, ...change } : route)),
  });
  return [
    ...routes.map(({ key, path, portId, stripPrefix }, index): FormField<DomainEditDraft> => ({
      kind: "group",
      key: `route-${key}`,
      label: `Route ${index + 1}`,
      fields: [
        {
          kind: "text",
          key: `route-${key}-path`,
          label: `Path of route ${index + 1}`,
          mono: true,
          placeholder: "/api/*",
          value: path,
          error:
            path !== "" && refused?.pointer === `/routes/${index}/path` ? refused.detail : null,
          set: (next) => edit(key, { path: next }),
        },
        {
          kind: "select",
          key: `route-${key}-port`,
          label: `Port of route ${index + 1}`,
          value: portId,
          placeholder: targets.length === 0 ? "No other HTTP ports" : "Pick an HTTP port",
          options: targets,
          ...(targetsNote === null ? {} : { hint: targetsNote }),
          set: (next) => edit(key, { portId: next }),
        },
        {
          kind: "check",
          key: `route-${key}-strip`,
          label: `Strip the prefix of route ${index + 1}`,
          hint: `The port receives /example instead of ${DomainRouting.pathProblem(path) === undefined ? DomainRouting.prefixOf(path) : "/api"}/example.`,
          checked: stripPrefix,
          set: (next) => edit(key, { stripPrefix: next }),
        },
        {
          kind: "press",
          key: `route-${key}-remove`,
          label: `Remove route ${index + 1}`,
          set: () => ({ ...draft, routes: routes.filter((route) => route.key !== key) }),
        },
      ],
    })),
    ...(routes.length >= DomainRouting.MAX_ROUTES
      ? []
      : ([
          {
            kind: "press",
            key: "add-route",
            label: "Add a path route",
            set: () => ({
              ...draft,
              routes: [
                ...routes,
                {
                  key: Math.max(-1, ...routes.map(({ key }) => key)) + 1,
                  path: "",
                  portId: "",
                  stripPrefix: false,
                },
              ],
            }),
          },
        ] satisfies ReadonlyArray<FormField<DomainEditDraft>>)),
  ];
};

const redirectFields = (
  draft: DomainEditDraft,
  refused: DomainRouting.Problem | null,
): ReadonlyArray<FormField<DomainEditDraft>> => [
  {
    kind: "text",
    key: "redirect-to",
    label: "Redirect to",
    mono: true,
    placeholder: "https://www.example.org",
    value: draft.to,
    error: refused === null ? null : refused.detail,
    set: (to) => ({ ...draft, to }),
  },
  {
    kind: "select",
    key: "redirect-status",
    label: "Redirect status",
    value: `${draft.status}`,
    options: REDIRECTS,
    set: (next) => ({
      ...draft,
      status: DomainRouting.REDIRECT_STATUSES.find((status) => `${status}` === next) ?? 308,
    }),
  },
  {
    kind: "check",
    key: "redirect-path",
    label: "Keep the path and query",
    hint: "A request for /docs?page=2 goes to the same path at the new URL.",
    checked: draft.preservePath,
    set: (preservePath) => ({ ...draft, preservePath }),
  },
];

const updateOf = (draft: DomainEditDraft, { domain, zones }: EditDomainSubject) =>
  domainUpdateOf(
    domain,
    draft,
    settledDns(draft, zoneChoices(zones, domain.hostname, domain.dnsIntegrationId)),
  );

const isRoutingEdited = (update: Gateway.DomainUpdate) =>
  update.redirect !== undefined || update.routes !== undefined;

export const { definition: EditDomainDialog, Message: EditDomainDialogMessage } = makeUnitDialog({
  name: "EditDomainDialog",
  subject: EditDomainSubject,
  draft: DomainEditDraft,
  title: ({ domain }) => `Edit ${domain.hostname}`,
  description: () => "Choose how the certificate is issued and where requests go.",
  submitLabel: "Save",
  words: {
    integration: "integration",
    provisionDns: "DNS records",
    proxied: "proxy",
    originLock: "origin lock",
    mode: "routing",
    to: "redirect URL",
    status: "redirect status",
    preservePath: "redirect path",
    routes: "path routes",
  },
  nameOf: ({ domain }) => domain.hostname,
  revisionOf: () => null,
  freshen: ({ domain }, latest) => ({ ...latest, domain }),
  draftOf: ({ domain }) => domainEditDraftOf(domain),
  fields: (draft, subject) => {
    const { domain, zones } = subject;
    const update = updateOf(draft, subject);
    const { refused } = isRoutingEdited(update)
      ? routingProblems(domain.hostname, draft)
      : { refused: null };
    const isRedirect = draft.mode === "redirect";
    return [
      ...httpDnsFields({
        draft,
        hostname: domain.hostname,
        zones,
        current: domain.dnsIntegrationId,
        set: (change) => ({ ...draft, ...change }),
      }),
      ...(update.provisionDns === false
        ? ([
            {
              kind: "note",
              key: "records-go",
              tone: "warning",
              title: `Alloco will delete the DNS records it created for ${domain.hostname}`,
              detail: "Add your own records before you save so that the site stays reachable.",
            },
          ] satisfies ReadonlyArray<FormField<DomainEditDraft>>)
        : []),
      {
        kind: "select",
        key: "mode",
        label: "Requests",
        value: draft.mode,
        options: [
          { value: "proxy", label: "Send to this server" },
          { value: "redirect", label: "Redirect to another URL" },
        ],
        ...(isRedirect
          ? {}
          : {
              hint: "A path route sends a path prefix to another HTTP port in this project. The longest matching prefix wins.",
            }),
        set: (mode) => (isMode(mode) ? { ...draft, mode } : draft),
      },
      ...(isRedirect ? redirectFields(draft, refused) : routeFields(draft, subject, refused)),
      ...(isRedirect && domain.routes.length > 0
        ? ([
            {
              kind: "note",
              key: "routes-go",
              tone: "warning",
              title: "Saving removes the path routes of this domain",
            },
          ] satisfies ReadonlyArray<FormField<DomainEditDraft>>)
        : []),
      ...(!isRedirect && domain.redirect !== null
        ? ([
            {
              kind: "note",
              key: "redirect-goes",
              tone: "warning",
              title: "Saving removes the redirect",
            },
          ] satisfies ReadonlyArray<FormField<DomainEditDraft>>)
        : []),
    ];
  },
  problemIn: (draft, subject) => {
    const { domain, zones } = subject;
    const update = updateOf(draft, subject);
    const choices = zoneChoices(zones, domain.hostname, domain.dnsIntegrationId);
    const routing = isRoutingEdited(update) ? routingProblems(domain.hostname, draft) : null;
    return (
      dnsProblem(domain.hostname, settledDns(draft, choices)) ??
      routing?.unfinished ??
      routing?.refused?.detail ??
      (Object.keys(update).length === 0 ? "These settings match the saved ones." : null)
    );
  },
  submit: (draft, subject) =>
    UpdateDomain.make({
      unitId: subject.domain.unitId,
      domainId: subject.domain.id,
      hostname: subject.domain.hostname,
      update: updateOf(draft, subject),
    }),
  done: (_, { domain }) => `${domain.hostname} saved`,
});

const MoveDomainSubject = Schema.Struct({ domain: Gateway.DirectDomain, zones: ZonesSchema });

export const { definition: MoveDomainDialog } = makeUnitDialog({
  name: "MoveDomainDialog",
  subject: MoveDomainSubject,
  draft: Schema.Struct({ integration: Gateway.DirectDomain.fields.dnsIntegrationId }),
  title: ({ domain }) => `Edit ${domain.hostname}`,
  description: () => "Choose which Cloudflare integration manages the DNS records of this domain.",
  submitLabel: "Save",
  words: { integration: "integration" },
  nameOf: ({ domain }) => domain.hostname,
  revisionOf: () => null,
  freshen: ({ domain }, latest) => ({ ...latest, domain }),
  draftOf: ({ domain }) => ({ integration: domain.dnsIntegrationId }),
  fields: (draft, { domain, zones }) => {
    const choices = zoneChoices(zones, domain.hostname, domain.dnsIntegrationId);
    return [
      {
        kind: "select",
        key: "integration",
        label: "Cloudflare integration",
        hint: "Alloco moves the DNS records to the zone of this integration.",
        value: draft.integration,
        options: choices,
        set: (next) => {
          const choice = choices.find(({ value }) => value === next);
          return choice === undefined ? draft : { integration: choice.value };
        },
      },
    ];
  },
  submit: ({ integration }, { domain }) =>
    UpdateDomain.make({
      unitId: domain.unitId,
      domainId: domain.id,
      hostname: domain.hostname,
      update: { dnsIntegrationId: integration },
    }),
  done: (_, { domain }) => `${domain.hostname} saved`,
});
