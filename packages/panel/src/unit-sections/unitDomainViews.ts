import { type Catalog, type Gateway, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { portLabel } from "./unitPortDraft.ts";

type Port = Catalog.UnitPort;
type Domain = Gateway.Domain;

export interface DomainTone {
  readonly label: string;
  readonly variant: "outline" | "success" | "warning" | "destructive";
}

export const DomainTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("http"), portId: Ids.PortId, label: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("direct"),
    portId: Ids.PortId,
    label: Schema.String,
    hostPort: Schema.Finite,
  }),
]);
export type DomainTarget = typeof DomainTarget.Type;

const sharedPortLabel = (group: ReadonlyArray<Port>, hostPort: number) => {
  const ports = group.toSorted((one, other) => one.protocol.localeCompare(other.protocol));
  const [first] = ports;
  const label =
    first !== undefined && ports.every((port) => port.containerPort === first.containerPort)
      ? `${first.containerPort}/${ports.map(({ protocol }) => protocol).join("+")}`
      : ports.map(portLabel).join(" and ");
  return `${label}, public port ${hostPort}`;
};

export const domainTargets = (ports: ReadonlyArray<Port>): ReadonlyArray<DomainTarget> => {
  const published = ports.filter(({ http, hostPort }) => !http && hostPort !== null);
  const hostPorts = new Set(published.flatMap(({ hostPort }) => hostPort ?? []));
  return [
    ...ports
      .filter(({ http }) => http)
      .map((port): DomainTarget => ({
        kind: "http",
        portId: port.id,
        label: `${portLabel(port)} (HTTP)`,
      })),
    ...[...hostPorts].flatMap((hostPort): ReadonlyArray<DomainTarget> => {
      const group = published.filter((port) => port.hostPort === hostPort);
      const port = group.find(({ protocol }) => protocol === "tcp") ?? group[0];
      return port === undefined
        ? []
        : [{ kind: "direct", portId: port.id, label: sharedPortLabel(group, hostPort), hostPort }];
    }),
  ];
};

export const claimIntro = (ports: ReadonlyArray<Port>) => {
  const targets = domainTargets(ports);
  const http = targets.some(({ kind }) => kind === "http");
  const direct = targets.some(({ kind }) => kind === "direct");
  if (http && direct)
    return "Choose an HTTP port for HTTPS or a published port for a direct connection.";
  if (http) return "Claim a domain to serve this site over HTTPS.";
  if (direct) return "Give players a name like play.example.org to use with the public port.";
  return ports.length === 0
    ? "Add an HTTP or published port first."
    : "Publish a port or add an HTTP port first.";
};

export const directAddress = (hostname: string, hostPort: number) => `${hostname}:${hostPort}`;

export const hostAddress = (hostPort: number, addresses: ReadonlyArray<string>) => {
  const address = addresses.map((each) => each.trim()).find((each) => each !== "");
  if (address === undefined) return `:${hostPort}`;
  return address.includes(":") && !address.startsWith("[")
    ? `[${address}]:${hostPort}`
    : `${address}:${hostPort}`;
};

export const portsOfDomain = (domain: Domain, ports: ReadonlyArray<Port>) => {
  const own = ports.find(({ id }) => id === domain.portId);
  if (domain.kind === "direct")
    return ports.filter(({ hostPort }) => hostPort !== null && hostPort === own?.hostPort);
  return domain.redirect === null && own !== undefined ? [own] : [];
};

export const addressesOnPort = (domain: Domain, port: Port, ports: ReadonlyArray<Port>) => {
  if (domain.kind === "direct")
    return port.hostPort !== null && portsOfDomain(domain, ports).some(({ id }) => id === port.id)
      ? [directAddress(domain.hostname, port.hostPort)]
      : [];
  if (domain.redirect !== null) return [];
  if (domain.portId === port.id) return [domain.hostname];
  return domain.routes
    .filter(({ portId }) => portId === port.id)
    .map(({ path }) => domain.hostname + path);
};

export const portAccess = (
  port: Port,
  addresses: ReadonlyArray<string>,
  domains: Pick<typeof Gateway.DomainList.Type, "routedPortIds"> | null,
) => {
  if (port.hostPort !== null || addresses.length > 0) return "Public";
  if (!port.http) return "Private";
  if (domains?.routedPortIds === undefined) return "Unknown";
  return domains.routedPortIds.includes(port.id) ? "Public" : "Private";
};

export const ACCESS_HINTS = {
  Private: "Use the internal address to connect from other servers in this project.",
  Public: "A domain on another server routes requests to this port.",
  Unknown: "Alloco couldn’t confirm whether a domain routes to this port.",
} as const satisfies Record<ReturnType<typeof portAccess>, string>;

const countOf = (names: ReadonlyArray<string>) =>
  names.length === 1 ? (names[0] ?? "") : `${names.length} domains`;

export const publishNotes = (domains: ReadonlyArray<Domain>, port: Port) => {
  const on = domains.filter(({ portId }) => portId === port.id);
  const http = on.filter(({ kind }) => kind === "http").map(({ hostname }) => hostname);
  const direct = on.filter(({ kind }) => kind === "direct").map(({ hostname }) => hostname);
  return {
    kept: http.length === 0 ? null : `${countOf(http)} will stay linked to this port.`,
    direct:
      direct.length === 0
        ? null
        : direct.length === 1
          ? `${direct[0]} follows a new public port. If you make the port private, Alloco deletes the domain and the DNS records it manages.`
          : `${direct.length} domains follow a new public port. If you make the port private, Alloco deletes them and the DNS records it manages.`,
  };
};

export const removalFacts = (
  port: Port,
  ports: ReadonlyArray<Port>,
  list: Pick<typeof Gateway.DomainList.Type, "domains" | "routedPortIds">,
) => {
  const released = list.domains.filter(({ portId }) => portId === port.id);
  const paths = list.domains
    .filter(({ kind, portId }) => kind === "http" && portId !== port.id)
    .flatMap((domain) => addressesOnPort(domain, port, ports));
  const isRouted = port.http && list.routedPortIds?.includes(port.id) !== false;
  return [
    ...(released.length === 0
      ? []
      : [
          {
            words:
              "Alloco will release these domains and remove any DNS records it manages for them.",
            items: released.map(({ hostname }) => hostname),
          },
        ]),
    ...(isRouted || paths.length > 0
      ? [
          {
            words: "Path routes to this port will be removed, including any from other servers.",
            items: paths,
          },
        ]
      : []),
  ];
};

export const certificateState = (domain: Gateway.HttpDomain) =>
  domain.acmeState === "waiting_for_dns" ? "waiting_for_dns" : domain.certificate.state;

const TLS: Readonly<Record<ReturnType<typeof certificateState>, DomainTone>> = {
  waiting_for_dns: { label: "Waiting for DNS", variant: "warning" },
  pending: { label: "Pending", variant: "warning" },
  failed: { label: "Failed", variant: "destructive" },
  active: { label: "Active", variant: "success" },
};

const DNS: Readonly<Record<Gateway.DnsState, DomainTone>> = {
  pending: { label: "Pending", variant: "warning" },
  synced: { label: "Synced", variant: "success" },
  conflict: { label: "Conflict", variant: "destructive" },
  failed: { label: "Failed", variant: "destructive" },
};

export const isDnsTroubled = ({ dns }: Domain) =>
  dns !== null && (dns.state === "conflict" || dns.state === "failed");

export const domainFacts = (domain: Domain, ports: ReadonlyArray<Port>) => {
  if (domain.kind === "direct") {
    const hostPort = ports.find(({ id }) => id === domain.portId)?.hostPort ?? null;
    return {
      certificate: hostPort === null ? "Direct" : `Direct (${hostPort})`,
      records: DNS[domain.dns.state],
      proxied: false,
      access: "DNS only",
    };
  }
  return {
    certificate: TLS[certificateState(domain)],
    /** Null where someone adds the records by hand. */
    records: domain.provisionDns ? DNS[domain.dns?.state ?? "pending"] : null,
    proxied: domain.provisionDns && domain.proxied,
    access: domain.originLock ? "Cloudflare only" : "Public",
  };
};

export const domainNotice = (domain: Domain) => {
  if (isDnsTroubled(domain))
    return domain.dns?.detail ?? "DNS setup failed. Check the records and try again.";
  if (domain.kind === "direct") return null;
  if (certificateState(domain) === "failed")
    return domain.certificate.reason ?? "Certificate issuance failed. Check the DNS records.";
  if (domain.dnsWarning !== null) return domain.dnsWarning.detail;
  if (domain.acmeState !== "waiting_for_dns") return null;
  if (domain.provisionDns) return domain.lastCheck?.summary ?? null;
  return domain.verification.verifiedAt === null
    ? "Add the DNS records to verify ownership and connect this domain."
    : "Point this domain at the node to enable HTTPS.";
};
