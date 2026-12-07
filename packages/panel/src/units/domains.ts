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

export interface DomainsIntro {
  readonly description: string;
  readonly empty: string;
  /** Reason claiming is disabled, or `null` when at least one port can be claimed. */
  readonly blocked: string | null;
}

/** Builds Domains card header, empty state, and claim-button gate copy based on the unit's ports. */
export const introOf = (ports: ReadonlyArray<UnitPort>): DomainsIntro => {
  const targets = targetsOf(ports);
  const http = targets.some((target) => target.kind === "http");
  const direct = targets.some((target) => target.kind === "direct");
  const unpublished = ports.some((port) => !port.http && port.hostPort === null);
  if (http && direct) {
    return {
      description:
        "HTTP ports are served over HTTPS through the gateway; published TCP and UDP ports get a name pointing straight at this node. The first HTTP domain is this server's primary address.",
      empty:
        "Give this server a domain like map.example.org for its website, or a name like play.example.org that players connect to instead of this node's address.",
      blocked: null,
    };
  }
  if (http) {
    return {
      description: unpublished
        ? "Routed through the gateway over HTTPS. The first domain is this server's primary address. Publish a TCP or UDP port in Ports to give it a domain too."
        : "Routed through the gateway over HTTPS. The first domain is this server's primary address.",
      empty:
        "Give this server a custom domain like map.example.org. Visitors connect over HTTPS, and alloco manages the certificate automatically.",
      blocked: null,
    };
  }
  if (direct) {
    return {
      description:
        "Names players connect to instead of this node's address, as name:port. Their DNS records point straight at this node.",
      empty:
        "Give players a name like play.example.org to connect to instead of this node's address.",
      blocked: null,
    };
  }
  if (unpublished) {
    return {
      description: "Publish a port in Ports above to give it a domain.",
      empty:
        "Publish this server's port in Ports above, then give players a name like play.example.org to connect to.",
      blocked: "Publish a port first, in Ports above.",
    };
  }
  return {
    description: "Add a port in Ports above to give this server a domain.",
    empty:
      "Add a port in Ports above. An HTTP port gets a domain served over HTTPS; a published TCP or UDP port gets a name pointing straight at this node.",
    blocked: "Add a port first, in Ports above.",
  };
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

const ACME: Readonly<Record<Schemas["AcmeState"], Tone>> = {
  waiting_for_dns: { label: "Waiting for DNS", tone: "warning" },
  active: { label: "Active", tone: "success" },
};

export interface DomainFacts {
  /** Certificate state badge for HTTP domains, or direct target label for TCP/UDP domains. */
  readonly certificate: Tone | string;
  /** Managed DNS provisioning status badge, or `null` for manual DNS. */
  readonly records: Tone | null;
  readonly proxied: boolean;
  readonly access: string;
  readonly check: "Retry" | "Check DNS" | null;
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
  const problem = retry ? (domain.dns?.detail ?? null) : null;
  if (domain.kind === "direct") {
    const hostPort = ports.find((port) => port.id === domain.portId)?.hostPort ?? null;
    return {
      certificate: hostPort === null ? "Direct" : `Direct (${hostPort})`,
      records: DNS_STATE[domain.dns.state],
      proxied: false,
      access: "DNS only",
      check: retry ? "Retry" : null,
      problem,
      warning: null,
      manual: false,
    };
  }
  const manual = !domain.provisionDns && domain.acmeState === "waiting_for_dns";
  return {
    certificate: ACME[domain.acmeState],
    records: domain.provisionDns ? DNS_STATE[domain.dns?.state ?? "pending"] : null,
    proxied: domain.provisionDns && domain.proxied,
    access: domain.originLock ? "Cloudflare only" : "Public",
    check: retry ? "Retry" : domain.acmeState === "waiting_for_dns" ? "Check DNS" : null,
    problem,
    warning: domain.dnsWarning,
    manual,
  };
};

export const hasDetail = (facts: DomainFacts) =>
  facts.problem !== null || facts.warning !== null || facts.manual;

/**
 * The name a published port is reached by: a synced direct domain on any port sharing its host
 * port, so both halves of a TCP+UDP pair read the same.
 */
export const directNameOf = (
  port: UnitPort,
  ports: ReadonlyArray<UnitPort>,
  domains: ReadonlyArray<Domain>,
): string | undefined => {
  if (port.hostPort === null) return undefined;
  const hostPortOf = new Map(ports.map((each) => [each.id, each.hostPort]));
  return domains.find(
    (domain) =>
      domain.kind === "direct" &&
      domain.dns.state === "synced" &&
      hostPortOf.get(domain.portId) === port.hostPort,
  )?.hostname;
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
