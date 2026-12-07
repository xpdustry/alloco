import type { Schemas } from "../api/client.ts";
import type { BadgeTone } from "../ui/Badge.tsx";

type Integration = Schemas["Integration"];
type HttpDomain = Schemas["HttpDomain"];

export const normalHostname = (input: string) => {
  const trimmed = input.trim().toLowerCase();
  return trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
};

export const isWildcard = (hostname: string) => hostname.startsWith("*.");

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/** The node's hostname rules, loosely: enough to know when records are worth showing. */
export const isHostname = (hostname: string, wildcard: boolean) => {
  const labels = hostname.split(".");
  const named = wildcard && labels[0] === "*" ? labels.slice(1) : labels;
  return (
    hostname.length <= 253 &&
    named.length >= 2 &&
    named.every((label) => LABEL.test(label)) &&
    !/^\d+$/u.test(named.at(-1) ?? "")
  );
};

/** Whether a Cloudflare zone holds `hostname` (a wildcard by the name under its `*.`). */
export const inZone = (hostname: string, zone: string) => {
  const name = hostname.replace(/^\*\./u, "");
  const apex = normalHostname(zone);
  return name === apex || name.endsWith(`.${apex}`);
};

/** Integrations that can keep records: Cloudflare ones holding a token. */
export const cloudflareOf = (integrations: ReadonlyArray<Integration>) =>
  integrations.filter(
    (integration) => integration.kind === "cloudflare" && integration.hasCredential,
  );

interface Targets {
  readonly v4: string | undefined;
  readonly v6: string | undefined;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

const compressed = (address: string) => {
  const url = URL.parse(`http://[${address}]`);
  return url === null ? address : url.hostname.slice(1, -1);
};

/** The node's first IPv4 and IPv6 address: the ones alloco itself writes when it keeps records. */
const targetsOf = (addresses: ReadonlyArray<string>): Targets => {
  const trimmed = addresses.map((address) => address.trim());
  const v6 = trimmed.find((address) => address.includes(":"));
  return {
    v4: trimmed.find((address) => IPV4.test(address)),
    v6: v6 === undefined ? undefined : compressed(v6.replace(/^\[|\]$/gu, "")),
  };
};

export interface DnsRecord {
  readonly type: "A" | "AAAA" | "TXT";
  readonly name: string;
  readonly value: string;
}

/** The name at the node: what alloco writes for a direct domain, and what to add by hand for one. */
export const addressRecords = (
  name: string,
  addresses: ReadonlyArray<string>,
): ReadonlyArray<DnsRecord> => {
  const { v4, v6 } = targetsOf(addresses);
  return [
    ...(v4 === undefined ? [] : [{ type: "A" as const, name, value: v4 }]),
    ...(v6 === undefined ? [] : [{ type: "AAAA" as const, name, value: v6 }]),
  ];
};

/** What to create by hand for a claim: the name at the node, and the TXT record proving it. */
export const domainRecords = (
  domain: Pick<HttpDomain, "hostname" | "verification">,
  addresses: ReadonlyArray<string>,
): ReadonlyArray<DnsRecord> => [
  ...addressRecords(domain.hostname, addresses),
  { type: "TXT", name: domain.verification.name, value: domain.verification.value },
];

export const DNS_STATE: Readonly<
  Record<Schemas["DnsState"], { readonly label: string; readonly tone: BadgeTone }>
> = {
  pending: { label: "Pending", tone: "warning" },
  synced: { label: "Synced", tone: "success" },
  conflict: { label: "Conflict", tone: "danger" },
  failed: { label: "Failed", tone: "danger" },
};

export interface DomainDraft {
  /** The picked Cloudflare integration's id, `""` for none (HTTP validation). */
  readonly integration: string;
  readonly provisionDns: boolean;
  readonly proxied: boolean;
  readonly originLock: boolean;
}

export const draftOfDomain = (domain: HttpDomain): DomainDraft => ({
  integration: domain.dnsIntegrationId ?? "",
  provisionDns: domain.provisionDns,
  proxied: domain.proxied,
  originLock: domain.originLock,
});

/** Drops what the rest of the draft no longer allows: no integration, no records; no records, no proxy. */
export const settle = (draft: DomainDraft, integrations: ReadonlyArray<string>): DomainDraft => {
  const integration = integrations.includes(draft.integration) ? draft.integration : "";
  const provisionDns = integration !== "" && draft.provisionDns;
  return { ...draft, integration, provisionDns, proxied: provisionDns && draft.proxied };
};

export const claimOf = (
  hostname: string,
  portId: string,
  draft: DomainDraft,
): Schemas["DomainClaim"] => ({
  hostname,
  portId,
  dnsIntegrationId: draft.integration === "" ? null : draft.integration,
  provisionDns: draft.provisionDns,
  proxied: draft.proxied,
  originLock: draft.originLock,
});

/** Only what changed, so a save never reverts a setting someone else changed meanwhile. */
export const domainUpdateOf = (domain: HttpDomain, draft: DomainDraft): Schemas["DomainUpdate"] => {
  const integration = draft.integration === "" ? null : draft.integration;
  return {
    ...(integration === domain.dnsIntegrationId ? {} : { dnsIntegrationId: integration }),
    ...(draft.provisionDns === domain.provisionDns ? {} : { provisionDns: draft.provisionDns }),
    ...(draft.proxied === domain.proxied ? {} : { proxied: draft.proxied }),
    ...(draft.originLock === domain.originLock ? {} : { originLock: draft.originLock }),
  };
};

/** Why a claim cannot be sent yet, or `null`; `""` when there is nothing to say (empty input). */
export const claimProblem = (hostname: string, draft: DomainDraft): string | null => {
  if (hostname === "") return "";
  if (!isHostname(hostname, true)) return "Use a full hostname, such as map.example.org.";
  if (isWildcard(hostname) && draft.integration === "") {
    return "A wildcard domain needs a Cloudflare integration: its certificate is issued through DNS.";
  }
  return null;
};
