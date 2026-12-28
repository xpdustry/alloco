import { ApprovedDomains, Catalog, DomainRouting, Gateway } from "@alloco/contract";
import * as Schema from "effect/Schema";
import type { Html } from "effect/ui/html";

import { PlainButton } from "../../ui/Button.ts";
import { Callout } from "../../ui/Callout.ts";
import { Glide } from "../../ui/Glide.ts";
import { makeFormDialog } from "../../ui/makeFormDialog.ts";
import { SelectField } from "../../ui/SelectField.ts";
import { UnitCheckbox, UnitTextField } from "../settings/unitFormFields.ts";
import { UnitDnsRecords } from "./DnsRecords.ts";
import {
  addressRecords,
  CloudflareZone,
  DnsDraft,
  dnsProblem,
  DomainEditDraft,
  domainEditDraftOf,
  domainUpdateOf,
  hostnameProblem,
  NO_DNS,
  type RouteDraft,
  routingProblems,
  settledDns,
  zoneChoices,
} from "./unitDomainDraft.ts";
import { directAddress, DomainTarget } from "./unitDomainViews.ts";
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
  return ApprovedDomains.isWildcard(hostname)
    ? "A wildcard domain needs an integration. Cloudflare DNS issues its certificate."
    : "With an integration, Cloudflare DNS issues the certificate instead of an HTTP check.";
};

const HttpDnsFields = <M>(
  h: Html.H<M>,
  options: {
    readonly draft: DnsSettings;
    readonly hostname: string;
    readonly zones: ClaimDomainSubject["zones"];
    readonly current: Gateway.HttpDomain["dnsIntegrationId"];
    readonly disabled: boolean;
    readonly onChange: (change: Partial<DnsSettings>) => M;
  },
) => {
  const { draft, hostname, zones, current, disabled, onChange } = options;
  const choices = zoneChoices(zones, hostname, current);
  const dns = settledDns(draft, choices);
  return [
    SelectField(h, {
      key: "integration",
      props: {
        labelLook: "plain",
        label: "Cloudflare integration",
        hint: zoneHint(hostname, zones, choices.length),
        value: dns.dnsIntegrationId ?? NONE,
        options: [{ value: NONE, label: "None (HTTP validation)" }, ...choices],
        disabled,
      },
      onEmit: {
        Picked: ({ value }) => onChange({ integration: value === NONE ? "" : value }),
      },
    }),
    dns.dnsIntegrationId === null
      ? null
      : UnitCheckbox(h, {
          key: "provision",
          label: "Create the DNS records for me",
          hint: "Alloco adds the A, AAAA and verification records at Cloudflare, keeps them pointed at this node, and deletes them when the domain goes. It never touches records it did not create.",
          checked: dns.provisionDns,
          disabled,
          onToggle: (provisionDns) => onChange({ provisionDns }),
        }),
    dns.provisionDns
      ? UnitCheckbox(h, {
          key: "proxied",
          label: "Proxy through Cloudflare (orange cloud)",
          hint: "Visitors connect to Cloudflare, which forwards them here and hides this node's address.",
          checked: dns.proxied,
          disabled,
          onToggle: (proxied) => onChange({ proxied }),
        })
      : null,
    UnitCheckbox(h, {
      key: "origin-lock",
      label: "Only allow traffic from Cloudflare (origin lock)",
      hint: "This refuses visitors who connect to the node directly. Turn it on only when Cloudflare proxies the domain.",
      checked: dns.originLock,
      disabled,
      onToggle: (originLock) => onChange({ originLock }),
    }),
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

const DirectFields = <M>(
  h: Html.H<M>,
  options: {
    readonly draft: ClaimDraft;
    readonly subject: ClaimDomainSubject;
    readonly hostPort: number;
    readonly disabled: boolean;
    readonly patch: (change: Partial<ClaimDraft>) => M;
  },
) => {
  const { draft, subject, hostPort, disabled, patch } = options;
  const hostname = ApprovedDomains.normalize(draft.hostname);
  const choices = zoneChoices(subject.zones, hostname, null);
  const keeper = keeperOf(draft, subject);
  const records = addressRecords(hostname, subject.addresses);
  return [
    subject.zones === null || subject.zones.length === 0
      ? h.div.key("no-zone").children(
          Callout(h, {
            tone: "info",
            title: "You add the DNS records yourself",
            children: [
              h.p("Alloco can only manage direct domains through a Cloudflare integration."),
            ],
          }),
        )
      : SelectField(h, {
          key: "keeper",
          props: {
            labelLook: "plain",
            label: "DNS records",
            value: keeper,
            options: [
              { value: "cloudflare", label: "Alloco manages them at Cloudflare" },
              { value: "manual", label: "I add them myself" },
            ],
            disabled,
          },
          onEmit: {
            Picked: ({ value }) => patch(isKeeper(value) ? { keeper: value } : {}),
          },
        }),
    keeper === "cloudflare"
      ? SelectField(h, {
          key: "zone",
          props: {
            labelLook: "plain",
            label: "Cloudflare integration",
            hint:
              hostname !== "" && choices.length === 0
                ? `No Cloudflare zone of this organisation holds ${hostname}.`
                : "Alloco creates DNS-only A and AAAA records in this zone. It deletes them with the domain.",
            value:
              (choices.find(({ value }) => value === draft.integration) ?? choices[0])?.value ?? "",
            options: choices,
            disabled,
          },
          onEmit: { Picked: ({ value: integration }) => patch({ integration }) },
        })
      : null,
    keeper === "manual" && hostnameProblem(hostname, "direct") === null
      ? records.length === 0
        ? h.div.key("no-address").children(
            Callout(h, {
              tone: "warning",
              title: "This node has no public address",
              children: [
                h.p("Ask a node admin to set one. The DNS records point to that address."),
              ],
            }),
          )
        : h.div
            .key("manual-records")
            .class("flex min-w-0 flex-col gap-2")
            .children(
              h.p
                .class("text-sm font-medium")
                .children(
                  `Add these records, then connect to ${directAddress(hostname, hostPort)}`,
                ),
              UnitDnsRecords(h, "manual-records", records),
            )
      : null,
  ];
};

const claimError = (draft: ClaimDraft, subject: ClaimDomainSubject) =>
  ApprovedDomains.normalize(draft.hostname) === "" ||
  (targetOf(draft, subject).kind !== "http" && keeperOf(draft, subject) === "manual")
    ? null
    : claimProblem(draft, subject);

const claimProblem = (draft: ClaimDraft, subject: ClaimDomainSubject) => {
  const hostname = ApprovedDomains.normalize(draft.hostname);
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
  const hostname = ApprovedDomains.normalize(draft.hostname);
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

export const { definition: ClaimDomainDialog } = makeFormDialog({
  name: "ClaimDomainDialog",
  subject: ClaimDomainSubject,
  draft: ClaimDraft,
  title: "Claim domain",
  description:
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
  seed: () => EMPTY_CLAIM,
  blockedBy: claimProblem,
  submit: (draft, subject) =>
    ClaimDomain.make({ unitId: subject.unit.id, claim: claimPayload(draft, subject) }),
  done: ({ hostname }) => `${ApprovedDomains.normalize(hostname)} claimed`,
  body: (h, { draft, subject, disabled, dialog, patch }) => {
    const target = targetOf(draft, subject);
    const hostname = ApprovedDomains.normalize(draft.hostname);
    const isApproved =
      target.kind === "http" &&
      hostnameProblem(hostname, "http") === null &&
      ApprovedDomains.approving(subject.approved, hostname) !== undefined;
    return [
      Glide(h, {
        content: h.div.class("grid gap-4"),
        children: [
          SelectField(h, {
            key: "port",
            props: {
              labelLook: "plain",
              label: "Port",
              value: target.portId,
              options: subject.targets.map(({ portId, label }) => ({ value: portId, label })),
              disabled,
            },
            onEmit: { Picked: ({ value: portId }) => patch({ portId }) },
          }),
          UnitTextField(h, {
            key: "hostname",
            label: "Hostname",
            mono: true,
            placeholder: target.kind === "direct" ? "play.example.org" : "map.example.org",
            value: draft.hostname,
            error: claimError(draft, subject),
            disabled,
            decorate: (input) => dialog.initialFocus(input),
            onUpdate: (hostname) => patch({ hostname }),
          }),
          isApproved
            ? h.div.key("approved").children(
                Callout(h, {
                  tone: "success",
                  title: "This domain is approved for your organisation",
                  children: [h.p("Alloco verifies it immediately.")],
                }),
              )
            : null,
          ...(target.kind === "direct"
            ? DirectFields(h, { draft, subject, hostPort: target.hostPort, disabled, patch })
            : HttpDnsFields(h, {
                draft,
                hostname,
                zones: subject.zones,
                current: null,
                disabled,
                onChange: patch,
              })),
        ],
      }),
    ];
  },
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

const updateOf = (draft: DomainEditDraft, { domain, zones }: EditDomainSubject) =>
  domainUpdateOf(
    domain,
    draft,
    settledDns(draft, zoneChoices(zones, domain.hostname, domain.dnsIntegrationId)),
  );

const isRoutingEdited = (update: Gateway.DomainUpdate) =>
  update.redirect !== undefined || update.routes !== undefined;

export const { definition: EditDomainDialog, Message: EditDomainDialogMessage } = makeFormDialog({
  name: "EditDomainDialog",
  subject: EditDomainSubject,
  draft: DomainEditDraft,
  title: ({ domain }) => `Edit ${domain.hostname}`,
  description: "Choose how the certificate is issued and where requests go.",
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
  seed: ({ domain }) => domainEditDraftOf(domain),
  blockedBy: (draft, subject) => {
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
  body: (h, { draft, subject, disabled, patch }) => {
    const { domain, zones, targets, targetsNote } = subject;
    const update = updateOf(draft, subject);
    const { refused } = isRoutingEdited(update)
      ? routingProblems(domain.hostname, draft)
      : { refused: null };
    const isRedirect = draft.mode === "redirect";
    const { routes } = draft;
    const editRoute = (key: number, change: Partial<RouteDraft>) =>
      patch({
        routes: routes.map((route) => (route.key === key ? { ...route, ...change } : route)),
      });
    return [
      Glide(h, {
        content: h.div.class("grid gap-4"),
        children: [
          ...HttpDnsFields(h, {
            draft,
            hostname: domain.hostname,
            zones,
            current: domain.dnsIntegrationId,
            disabled,
            onChange: patch,
          }),
          update.provisionDns === false
            ? h.div.key("records-go").children(
                Callout(h, {
                  tone: "warning",
                  title: `Alloco will delete the DNS records it created for ${domain.hostname}`,
                  children: [
                    h.p("Add your own records before you save so that the site stays reachable."),
                  ],
                }),
              )
            : null,
          SelectField(h, {
            key: "mode",
            props: {
              labelLook: "plain",
              label: "Requests",
              value: draft.mode,
              options: [
                { value: "proxy", label: "Send to this server" },
                { value: "redirect", label: "Redirect to another URL" },
              ],
              disabled,
              ...(isRedirect
                ? {}
                : {
                    hint: "A path route sends a path prefix to another HTTP port in this project. The longest matching prefix wins.",
                  }),
            },
            onEmit: { Picked: ({ value }) => patch(isMode(value) ? { mode: value } : {}) },
          }),
          ...(isRedirect
            ? [
                UnitTextField(h, {
                  key: "redirect-to",
                  label: "Redirect to",
                  mono: true,
                  placeholder: "https://www.example.org",
                  value: draft.to,
                  error: refused === null ? null : refused.detail,
                  disabled,
                  onUpdate: (to) => patch({ to }),
                }),
                SelectField(h, {
                  key: "redirect-status",
                  props: {
                    labelLook: "plain",
                    label: "Redirect status",
                    value: `${draft.status}`,
                    options: REDIRECTS,
                    disabled,
                  },
                  onEmit: {
                    Picked: ({ value }) =>
                      patch({
                        status:
                          DomainRouting.REDIRECT_STATUSES.find((status) => `${status}` === value) ??
                          308,
                      }),
                  },
                }),
                UnitCheckbox(h, {
                  key: "redirect-path",
                  label: "Keep the path and query",
                  hint: "A request for /docs?page=2 goes to the same path at the new URL.",
                  checked: draft.preservePath,
                  disabled,
                  onToggle: (preservePath) => patch({ preservePath }),
                }),
              ]
            : [
                ...routes.map(({ key, path, portId, stripPrefix }, index) =>
                  h.fieldset
                    .key(`route-${key}`)
                    .class("grid min-w-0 gap-3 rounded-lg border p-3")
                    .children(
                      h.legend.class("px-1 text-xs font-medium").children(`Route ${index + 1}`),
                      UnitTextField(h, {
                        key: `route-${key}-path`,
                        label: `Path of route ${index + 1}`,
                        mono: true,
                        placeholder: "/api/*",
                        value: path,
                        error:
                          path !== "" && refused?.pointer === `/routes/${index}/path`
                            ? refused.detail
                            : null,
                        disabled,
                        onUpdate: (next) => editRoute(key, { path: next }),
                      }),
                      SelectField(h, {
                        key: `route-${key}-port`,
                        props: {
                          labelLook: "plain",
                          label: `Port of route ${index + 1}`,
                          value: portId,
                          placeholder:
                            targets.length === 0 ? "No other HTTP ports" : "Pick an HTTP port",
                          options: targets,
                          disabled,
                          ...(targetsNote === null ? {} : { hint: targetsNote }),
                        },
                        onEmit: { Picked: ({ value: next }) => editRoute(key, { portId: next }) },
                      }),
                      UnitCheckbox(h, {
                        key: `route-${key}-strip`,
                        label: `Strip the prefix of route ${index + 1}`,
                        hint: `The port receives /example instead of ${DomainRouting.pathProblem(path) === undefined ? DomainRouting.prefixOf(path) : "/api"}/example.`,
                        checked: stripPrefix,
                        disabled,
                        onToggle: (next) => editRoute(key, { stripPrefix: next }),
                      }),
                      PlainButton(h)
                        .key(`route-${key}-remove`)
                        .class(
                          "touch-target relative w-fit rounded-sm text-sm underline underline-offset-4 focus-ring disabled:opacity-50",
                        )
                        .disabled(disabled)
                        .on("click", patch({ routes: routes.filter((route) => route.key !== key) }))
                        .children(`Remove route ${index + 1}`),
                    ),
                ),
                routes.length >= DomainRouting.MAX_ROUTES
                  ? null
                  : PlainButton(h)
                      .key("add-route")
                      .class(
                        "touch-target relative w-fit rounded-sm text-sm underline underline-offset-4 focus-ring disabled:opacity-50",
                      )
                      .disabled(disabled)
                      .on(
                        "click",
                        patch({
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
                      )
                      .children("Add a path route"),
              ]),
          isRedirect && domain.routes.length > 0
            ? h.div.key("routes-go").children(
                Callout(h, {
                  tone: "warning",
                  title: "Saving removes the path routes of this domain",
                }),
              )
            : null,
          !isRedirect && domain.redirect !== null
            ? h.div.key("redirect-goes").children(
                Callout(h, {
                  tone: "warning",
                  title: "Saving removes the redirect",
                }),
              )
            : null,
        ],
      }),
    ];
  },
});

const MoveDomainSubject = Schema.Struct({ domain: Gateway.DirectDomain, zones: ZonesSchema });

export const { definition: MoveDomainDialog } = makeFormDialog({
  name: "MoveDomainDialog",
  subject: MoveDomainSubject,
  draft: Schema.Struct({ integration: Gateway.DirectDomain.fields.dnsIntegrationId }),
  title: ({ domain }) => `Edit ${domain.hostname}`,
  description: "Choose which Cloudflare integration manages the DNS records of this domain.",
  submitLabel: "Save",
  words: { integration: "integration" },
  nameOf: ({ domain }) => domain.hostname,
  seed: ({ domain }) => ({ integration: domain.dnsIntegrationId }),
  submit: ({ integration }, { domain }) =>
    UpdateDomain.make({
      unitId: domain.unitId,
      domainId: domain.id,
      hostname: domain.hostname,
      update: { dnsIntegrationId: integration },
    }),
  done: (_, { domain }) => `${domain.hostname} saved`,
  body: (h, { draft, subject: { domain, zones }, disabled, edit }) => {
    const choices = zoneChoices(zones, domain.hostname, domain.dnsIntegrationId);
    return [
      SelectField(h, {
        key: "integration",
        props: {
          labelLook: "plain",
          label: "Cloudflare integration",
          hint: "Alloco moves the DNS records to the zone of this integration.",
          value: draft.integration,
          options: choices,
          disabled,
        },
        onEmit: {
          Picked: ({ value: next }) => {
            const choice = choices.find(({ value }) => value === next);
            return edit(choice === undefined ? draft : { integration: choice.value });
          },
        },
      }),
    ];
  },
});
