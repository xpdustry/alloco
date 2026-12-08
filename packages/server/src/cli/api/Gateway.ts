import { Catalog, Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import { usage } from "./Exit.ts";
import * as Render from "./Render.ts";

const certificateOf = (domain: Gateway.HttpDomain) => {
  if (domain.acmeState === "waiting_for_dns") return "waiting for DNS";
  const { certificate } = domain;
  if (certificate.state === "failed") return `failed: ${certificate.reason ?? "unknown"}`;
  if (certificate.state === "pending") return "pending";
  return `active until ${Render.when(certificate.notAfter)}`;
};

const recordsOf = (dns: Gateway.DnsProvisioning | null, proxied = false) => {
  if (dns === null) return "-";
  const state = proxied ? `${dns.state}, proxied` : dns.state;
  return dns.detail === null ? state : `${state}: ${dns.detail}`;
};

const domainRow = (domain: Gateway.Domain) =>
  domain.kind === "direct"
    ? [domain.id, domain.hostname, "direct", "-", "-", recordsOf(domain.dns), domain.portId]
    : [
        domain.id,
        domain.hostname,
        "http",
        certificateOf(domain),
        domain.dnsWarning === null
          ? "-"
          : `${domain.dnsWarning.detail} Since ${Render.when(domain.dnsWarning.since)}`,
        recordsOf(domain.dns, domain.proxied),
        domain.portId,
      ];

const DOMAIN_HEADERS = ["DOMAIN", "HOSTNAME", "KIND", "CERTIFICATE", "DNS", "RECORDS", "PORT"];

const showDomains = Render.answer(Gateway.DomainList, (list) =>
  Render.table(DOMAIN_HEADERS, Arr.map(list.domains, domainRow)),
);
const showDomain = Render.answer(Gateway.Domain, (domain) =>
  Render.table(DOMAIN_HEADERS, [domainRow(domain)]),
);

const domainId = Args.argument("domain", Ids.DomainClaimId, "Domain ID (dom_...)");

const originLock = Flag.Boolean("origin-lock").pipe(
  Flag.withDescription(
    "Restrict an HTTP domain or the panel to Cloudflare's edge (--origin-lock) or allow direct traffic (--no-origin-lock)",
  ),
);

const provisionDns = Flag.Boolean("provision-dns").pipe(
  Flag.withDescription(
    "Manage an HTTP domain's DNS records at Cloudflare (requires --dns), or delete alloco-managed records (--no-provision-dns); always on for TCP/UDP ports",
  ),
  Flag.optional,
);

const proxied = Flag.Boolean("proxied").pipe(
  Flag.withDescription(
    "Proxy an HTTP domain's managed DNS records through Cloudflare (--proxied) or leave DNS-only (--no-proxied)",
  ),
  Flag.optional,
);

interface DomainSettings {
  readonly dns: Option.Option<Ids.IntegrationId | null>;
  readonly originLock: Option.Option<boolean>;
  readonly provisionDns: Option.Option<boolean>;
  readonly proxied: Option.Option<boolean>;
}

const settingsOf = (given: DomainSettings) => ({
  ...Args.some("dnsIntegrationId", given.dns),
  ...Args.some("originLock", given.originLock),
  ...Args.some("provisionDns", given.provisionDns),
  ...Args.some("proxied", given.proxied),
});

const domainList = Command.make("list", { unit: Args.unit }, ({ unit }) =>
  Calls.read((api) => api.gateway.listDomains({ params: { unitId: unit } }), showDomains),
).pipe(Command.withDescription("List domains attached to a unit"));

const domainClaim = Command.make(
  "claim",
  {
    unit: Args.unit,
    hostname: Args.argument("hostname", Schema.String, "Hostname to claim"),
    port: Args.flag(
      "port",
      Ids.PortId,
      "Unit port ID (prt_...): an HTTP port, or a published TCP or UDP port",
    ),
    dns: Args.flag(
      "dns",
      Ids.IntegrationId,
      "Cloudflare integration ID (int_...): enables DNS-01 certificates on HTTP ports, and manages A/AAAA records on published TCP/UDP ports (required)",
    ).pipe(Flag.optional),
    originLock: originLock.pipe(Flag.optional),
    provisionDns,
    proxied,
    approval: Calls.approval,
  },
  ({ unit, hostname, port, approval, ...settings }) =>
    Calls.send(approval, (api, headers) =>
      api.gateway.claimDomain({
        params: { unitId: unit },
        headers,
        payload: { portId: port, hostname, ...settingsOf(settings) },
      }),
    ).pipe(Effect.flatMap(showDomain)),
).pipe(
  Command.withDescription(
    "Attach a hostname to a unit's port: HTTPS through the gateway for an HTTP port, DNS-only A/AAAA records at Cloudflare for a published TCP or UDP port",
  ),
);

/** `--dns <int_...|none>`, left as it is when omitted. */
const dnsOrNone = (description: string) =>
  Flag.String("dns").pipe(
    Flag.withMetavar("INTEGRATION"),
    Flag.withDescription(description),
    Flag.mapEffect(Args.orNone(Ids.IntegrationId)),
    Flag.optional,
  );

const domainUpdate = Command.make(
  "update",
  {
    unit: Args.unit,
    domain: domainId,
    dns: dnsOrNone(
      "Cloudflare integration (int_...) issuing by DNS-01 or keeping a TCP or UDP port's records, or none for HTTP-01",
    ),
    originLock: originLock.pipe(Flag.optional),
    provisionDns,
    proxied,
    approval: Calls.approval,
  },
  ({ unit, domain, approval, ...settings }) => {
    const payload = settingsOf(settings);
    return Object.keys(payload).length === 0
      ? usage("pass --dns, --[no-]origin-lock, --[no-]provision-dns, or --[no-]proxied")
      : Calls.send(approval, (api, headers) =>
          api.gateway.updateDomain({
            params: { unitId: unit, domainId: domain },
            headers,
            payload,
          }),
        ).pipe(Effect.flatMap(showDomain));
  },
).pipe(
  Command.withDescription(
    "Update a domain's DNS integration, origin lock, or managed DNS settings",
  ),
);

const domainRetry = Command.make(
  "retry",
  { unit: Args.unit, domain: domainId, approval: Calls.approval },
  ({ unit, domain, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.gateway.retryDomain({ params: { unitId: unit, domainId: domain }, headers }),
    ).pipe(Effect.flatMap(showDomain)),
).pipe(
  Command.withDescription(
    "Retry DNS verification and certificate checks, or re-sync managed DNS records at Cloudflare",
  ),
);

const domainRelease = Command.make(
  "release",
  { unit: Args.unit, domain: domainId, approval: Calls.approval },
  ({ unit, domain, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.gateway.releaseDomain({ params: { unitId: unit, domainId: domain }, headers }),
    ).pipe(Effect.andThen(Render.done(`released ${domain}`, { domainId: domain }))),
).pipe(Command.withDescription("Release a claimed domain from a unit"));

export const domain = Command.make("domain").pipe(
  Command.withDescription("Manage unit hostnames: HTTPS for HTTP ports, DNS records for the rest"),
  Command.withSubcommands([domainList, domainClaim, domainUpdate, domainRetry, domainRelease]),
);

const showGateway = Render.answer(Gateway.GatewayStatus, (status) =>
  Render.fields([
    ["state", status.state],
    ["desired", Render.orDash(status.desiredRevision)],
    ["applied", Render.orDash(status.appliedRevision)],
    ["checked at", Render.when(status.checkedAt)],
    ["applied at", Render.when(status.lastAppliedAt)],
    ["unreachable since", Render.when(status.unreachableSince)],
    ["failures", String(status.failures)],
    [
      "last error",
      status.lastError === null ? "-" : `${status.lastError.tag}: ${status.lastError.detail}`,
    ],
    ["panel hostname", Render.orDash(status.panelHostname)],
    ["panel dns", Render.orDash(status.panelDnsIntegrationId)],
    ["panel origin lock", status.panelOriginLock ? "on" : "off"],
  ]),
);

const gatewayStatus = Command.make("status", {}, () =>
  Calls.read((api) => api.gateway.getGateway(), showGateway),
).pipe(Command.withDescription("Show gateway route status and last error (node admin)"));

const gatewayReconcile = Command.make("reconcile", {}, () =>
  Calls.read((api) => api.gateway.reconcileGateway(), showGateway),
).pipe(Command.withDescription("Re-push gateway routes now (node admin)"));

const gatewayPanelHostname = Command.make(
  "panel-hostname",
  {
    hostname: Argument.String("hostname").pipe(
      Argument.withDescription(
        "Hostname the panel is served at, or none to stop serving it by name",
      ),
      Argument.mapEffect(Args.orNone(Gateway.PanelHostname.fields.hostname.members[0])),
    ),
    dns: dnsOrNone(
      "Any organisation's Cloudflare integration (int_...) issuing the panel's certificate by DNS-01, or none for HTTP-01",
    ),
    originLock: originLock.pipe(Flag.optional),
    approval: Calls.approval,
  },
  ({ hostname, dns, originLock: lock, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.gateway.setPanelHostname({
        headers,
        payload: {
          hostname,
          ...Args.some("dnsIntegrationId", dns),
          ...Args.some("originLock", lock),
        },
      }),
    ).pipe(Effect.flatMap(showGateway)),
).pipe(
  Command.withDescription(
    "Set the hostname the panel is served at, and how its certificate is issued; no unit may claim it (node admin)",
  ),
);

export const gateway = Command.make("gateway").pipe(
  Command.withDescription("Inspect and reconcile the node gateway"),
  Command.withSubcommands([gatewayStatus, gatewayReconcile, gatewayPanelHostname]),
);

const portRow = (port: Catalog.UnitPort) => [
  port.id,
  `${port.containerPort}/${port.protocol}`,
  port.http ? "yes" : "-",
  port.hostPort === null ? "-" : String(port.hostPort),
];

const PORT_HEADERS = ["PORT", "CONTAINER", "HTTP", "PUBLISHED"];

const showPorts = Render.answer(Catalog.PortList, (list) =>
  Render.table(PORT_HEADERS, Arr.map(list.ports, portRow)),
);
const showPort = Render.answer(Catalog.UnitPort, (port) =>
  Render.table(PORT_HEADERS, [portRow(port)]),
);

const portId = Args.argument("port", Ids.PortId, "Port ID (prt_...)");

const PortNumber = Schema.FiniteFromString.pipe(
  Schema.decodeTo(Catalog.PortCreate.fields.containerPort),
);

const hostPort = Flag.String("host-port").pipe(
  Flag.withMetavar("PORT"),
  Flag.withDescription(
    "Publish on this node port from the organisation's ranges, or none to unpublish",
  ),
  Flag.mapEffect(Args.orNone(PortNumber)),
  Flag.optional,
);

const portList = Command.make("list", { unit: Args.unit }, ({ unit }) =>
  Calls.read((api) => api.catalog.listPorts({ params: { unitId: unit } }), showPorts),
).pipe(Command.withDescription("List a unit's container ports and where each is published"));

const portAdd = Command.make(
  "add",
  {
    unit: Args.unit,
    containerPort: Args.argument("container-port", PortNumber, "Port the container listens on"),
    protocol: Flag.Literals("protocol", Catalog.Protocol.literals).pipe(
      Flag.withDescription("Transport protocol"),
      Flag.withDefault("tcp" as const),
    ),
    http: Flag.Boolean("http").pipe(
      Flag.withDescription("Serves HTTP, so domains can route to it"),
      Flag.optional,
    ),
    hostPort,
    approval: Calls.approval,
  },
  ({ unit, containerPort, protocol, http, hostPort: published, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.catalog.addPort({
        params: { unitId: unit },
        headers,
        payload: {
          containerPort,
          protocol,
          ...Args.some("http", http),
          ...Args.some("hostPort", published),
        },
      }),
    ).pipe(Effect.flatMap(showPort)),
).pipe(
  Command.withDescription("Open a container port; a running unit publishes it on its next start"),
);

const portEdit = Command.make(
  "edit",
  { unit: Args.unit, port: portId, hostPort, approval: Calls.approval },
  ({ unit, port, hostPort: published, approval }) =>
    Option.match(published, {
      onNone: () => usage("pass --host-port PORT or --host-port none"),
      onSome: (at) =>
        Calls.send(approval, (api, headers) =>
          api.catalog.updatePort({
            params: { unitId: unit, portId: port },
            headers,
            payload: { hostPort: at },
          }),
        ).pipe(Effect.flatMap(showPort)),
    }),
).pipe(
  Command.withDescription(
    "Publish, move, or unpublish a port; a published port of a running unit only moves once it stops",
  ),
);

const portRemove = Command.make(
  "remove",
  { unit: Args.unit, port: portId, approval: Calls.approval },
  ({ unit, port, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.catalog.removePort({ params: { unitId: unit, portId: port }, headers }),
    ).pipe(Effect.andThen(Render.done(`removed ${port}`, { portId: port }))),
).pipe(Command.withDescription("Remove a container port"));

export const port = Command.make("port").pipe(
  Command.withDescription("Manage a unit's container ports and their published node ports"),
  Command.withSubcommands([portList, portAdd, portEdit, portRemove]),
);
