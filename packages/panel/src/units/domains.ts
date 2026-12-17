import type { Schemas } from "../api/client.ts";
import type { BadgeTone } from "../ui/Badge.tsx";
import { DNS_STATE, isHostname, isWildcard } from "./dns.ts";

type UnitPort = Schemas["UnitPort"];
type Domain = Schemas["Domain"];

interface Tone {
  readonly label: string;
  readonly tone: BadgeTone;
}

/** What a domain can attach to: an HTTP port, or the published TCP/UDP ports behind one host port. */
export type Target =
  | { readonly kind: "http"; readonly portId: string; readonly label: string }
  | {
      readonly kind: "direct";
      readonly portId: string;
      readonly label: string;
      readonly hostPort: number;
    };

const groupLabel = (unsorted: ReadonlyArray<UnitPort>, hostPort: number) => {
  const group = unsorted.toSorted((one, other) => one.protocol.localeCompare(other.protocol));
  const inside = new Set(group.map((port) => port.containerPort));
  const ports =
    inside.size === 1
      ? `${group[0]?.containerPort}/${group.map((port) => port.protocol).join("+")}`
      : group.map((port) => `${port.containerPort}/${port.protocol}`).join(" and ");
  return `${ports}, public port ${hostPort}`;
};

/**
 * Every port a domain can be claimed on: HTTP ports, then published TCP/UDP ports grouped by host
 * port, so a pair sharing one is one choice. A group claims on its TCP port when it has one.
 */
export const targetsOf = (ports: ReadonlyArray<UnitPort>): ReadonlyArray<Target> => {
  const groups = new Map<number, Array<UnitPort>>();
  for (const port of ports) {
    if (port.http || port.hostPort === null) continue;
    groups.set(port.hostPort, [...(groups.get(port.hostPort) ?? []), port]);
  }
  return [
    ...ports
      .filter((port) => port.http)
      .map((port): Target => ({
        kind: "http",
        portId: port.id,
        label: `${port.containerPort}/${port.protocol} (HTTP)`,
      })),
    ...[...groups].map(([hostPort, group]): Target => ({
      kind: "direct",
      portId: (group.find((port) => port.protocol === "tcp") ?? group[0])?.id ?? "",
      label: groupLabel(group, hostPort),
      hostPort,
    })),
  ];
};

/** A direct name follows every protocol published on the same host port. */
export const portsForDomain = (domain: Domain, ports: ReadonlyArray<UnitPort>) => {
  if (domain.kind === "http") {
    if (domain.redirect !== null) return [];
    return ports.filter(
      (port) =>
        port.id === domain.portId || domain.routes.some((route) => route.portId === port.id),
    );
  }
  const published = ports.find((port) => port.id === domain.portId)?.hostPort;
  return ports.filter((port) => port.hostPort !== null && port.hostPort === published);
};

/** HTTP paths can point here from a domain owned by a different server. */
export const portAccess = (
  port: UnitPort,
  linked: readonly Domain[],
  routedPortIds: readonly string[] | undefined,
) => {
  if (port.hostPort !== null || linked.length > 0) return "Public";
  if (!port.http) return "Private";
  if (routedPortIds === undefined) return "Unknown";
  return routedPortIds.includes(port.id) ? "Public" : "Private";
};

/** Copy the path as well when the hostname's root points to a different port. */
export const endpointsForPort = (domain: Domain, port: UnitPort): ReadonlyArray<string> => {
  if (domain.kind === "direct")
    return port.hostPort === null ? [] : [directAddress(domain.hostname, port.hostPort)];
  if (domain.redirect !== null) return [];
  if (domain.portId === port.id) return [domain.hostname];
  return domain.routes
    .filter((route) => route.portId === port.id)
    .map((route) => domain.hostname + route.path);
};

export const introOf = (ports: ReadonlyArray<UnitPort>) => {
  const http = ports.some((port) => port.http);
  const direct = ports.some((port) => !port.http && port.hostPort !== null);
  if (http && direct)
    return {
      empty: "Choose an HTTP port for HTTPS or a published port for a direct connection.",
      blocked: null,
    };
  if (http) return { empty: "Claim a domain to serve this site over HTTPS.", blocked: null };
  if (direct)
    return {
      empty: "Give players a name like play.example.org to use with the public port.",
      blocked: null,
    };
  const blocked =
    ports.length === 0
      ? "Add an HTTP or published port first."
      : "Publish a port or add an HTTP port first.";
  return { empty: blocked, blocked };
};

/** Why a direct domain's hostname cannot be sent yet, or `null`; `""` while nothing is typed. */
export const directProblem = (hostname: string): string | null => {
  if (hostname === "") return "";
  if (isWildcard(hostname)) return "A TCP or UDP port takes one exact name, not a wildcard.";
  return isHostname(hostname, false) ? null : "Use a full hostname, such as play.example.org.";
};

export type Keeper = "cloudflare" | "manual";

/** Who keeps a direct domain's records: by hand while the organisation offers no integration. */
export const keeperOf = (offered: number | null, chosen: Keeper | null): Keeper =>
  offered === null || offered === 0 ? "manual" : (chosen ?? "cloudflare");

export const directAddress = (hostname: string, hostPort: number) => `${hostname}:${hostPort}`;

export const certificateState = (domain: Schemas["HttpDomain"]) =>
  domain.acmeState === "waiting_for_dns" ? "waiting_for_dns" : domain.certificate.state;

const TLS: Readonly<Record<ReturnType<typeof certificateState>, Tone>> = {
  waiting_for_dns: { label: "Waiting for DNS", tone: "warning" },
  pending: { label: "Pending", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
  active: { label: "Active", tone: "success" },
};

export interface DomainFacts {
  /** Certificate state badge for HTTP domains, or direct target label for TCP/UDP domains. */
  readonly certificate: Tone | string;
  /** Managed DNS provisioning status badge, or `null` for manual DNS. */
  readonly records: Tone | null;
  readonly proxied: boolean;
  readonly access: string;
  readonly retry: boolean;
  /** Actionable detail for `conflict` or `failed` DNS states. */
  readonly problem: string | null;
  readonly warning: Schemas["DomainDnsWarning"] | null;
  /** True for an HTTP domain waiting on manual DNS records (shown inline under the row). */
  readonly manual: boolean;
}

const troubled = (dns: Schemas["DnsProvisioning"] | null) =>
  dns !== null && (dns.state === "conflict" || dns.state === "failed");

/** Derives table row display state from a domain and its unit's ports. */
export const factsOf = (domain: Domain, ports: ReadonlyArray<UnitPort>): DomainFacts => {
  const retry = troubled(domain.dns);
  const problem = retry
    ? (domain.dns?.detail ?? "DNS setup failed. Check the records and retry.")
    : null;
  if (domain.kind === "direct") {
    const hostPort = ports.find((port) => port.id === domain.portId)?.hostPort ?? null;
    return {
      certificate: hostPort === null ? "Direct" : `Direct (${hostPort})`,
      records: DNS_STATE[domain.dns.state],
      proxied: false,
      access: "DNS only",
      retry,
      problem,
      warning: null,
      manual: false,
    };
  }
  const manual = !domain.provisionDns && domain.acmeState === "waiting_for_dns";
  return {
    certificate: TLS[certificateState(domain)],
    records: domain.provisionDns ? DNS_STATE[domain.dns?.state ?? "pending"] : null,
    proxied: domain.provisionDns && domain.proxied,
    access: domain.originLock ? "Cloudflare only" : "Public",
    retry,
    problem,
    warning: domain.dnsWarning,
    manual,
  };
};

/** The most useful next step for a collapsed row. Full diagnostics stay available on demand. */
export const domainNotice = (domain: Domain, facts: DomainFacts) => {
  if (facts.problem) return facts.problem;
  if (domain.kind === "direct") return null;
  if (certificateState(domain) === "failed") {
    return domain.certificate.reason ?? "Certificate issuance failed. Check the DNS records.";
  }
  if (facts.warning !== null) return facts.warning.detail;
  if (facts.manual)
    return domain.verification.verifiedAt === null
      ? "Add the DNS records to verify ownership and connect this domain."
      : "Point this domain at the node to enable HTTPS.";
  if (domain.acmeState === "waiting_for_dns") return domain.lastCheck?.summary ?? null;
  return null;
};

/**
 * The name a published port is reached by: a synced direct domain on any port sharing its host
 * port, so both halves of a TCP+UDP pair read the same.
 */
export const directDomainOf = (
  port: UnitPort,
  ports: ReadonlyArray<UnitPort>,
  domains: ReadonlyArray<Domain>,
) => {
  if (port.hostPort === null) return undefined;
  const hostPortOf = new Map(ports.map((each) => [each.id, each.hostPort]));
  const matching = domains.filter(
    (domain) =>
      domain.kind === "direct" &&
      domain.dns.state === "synced" &&
      hostPortOf.get(domain.portId) === port.hostPort,
  );
  return matching.find((domain) => domain.primary) ?? matching[0];
};

export interface PortDomainNotes {
  /** HTTP domains: the gateway routes them however the port is published. */
  readonly kept: string | null;
  /** Direct domains: they follow a new public port, and go when the port is made private. */
  readonly direct: string | null;
}

/** What editing a port's public binding does to the domains on it. */
export const portDomainNotes = (
  domains: ReadonlyArray<Domain>,
  portId: string,
): PortDomainNotes => {
  const on = domains.filter((domain) => domain.portId === portId);
  const http = on.filter((domain) => domain.kind === "http").map((domain) => domain.hostname);
  const direct = on.filter((domain) => domain.kind === "direct").map((domain) => domain.hostname);
  return {
    kept:
      http.length === 0
        ? null
        : http.length === 1
          ? `${http[0]} will stay linked to this port.`
          : `${http.length} domains will stay linked to this port.`,
    direct:
      direct.length === 0
        ? null
        : direct.length === 1
          ? `${direct[0]} follows a new public port. Making the port private deletes it and the DNS records alloco keeps for it.`
          : `${direct.length} domains follow a new public port. Making the port private deletes them and the DNS records alloco keeps for them.`,
  };
};
