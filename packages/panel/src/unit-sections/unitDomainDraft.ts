import { DomainRouting, Gateway, Ids } from "@alloco/contract";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface DnsRecord {
  readonly type: "A" | "AAAA" | "TXT";
  readonly name: string;
  readonly value: string;
}

export const normalHostname = (typed: string) => {
  const name = typed.trim().toLowerCase();
  return name.endsWith(".") ? name.slice(0, -1) : name;
};

export const isWildcard = (hostname: string) => hostname.startsWith("*.");

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

const isHostname = (hostname: string) => {
  const labels = hostname.split(".");
  return (
    hostname.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => LABEL.test(label)) &&
    !/^\d+$/u.test(labels.at(-1) ?? "")
  );
};

export const hostnameProblem = (hostname: string, kind: Gateway.Domain["kind"]) => {
  if (kind === "http")
    return isHostname(hostname.replace(/^\*\./u, ""))
      ? null
      : "Use a full hostname, such as map.example.org.";
  if (isWildcard(hostname)) return "A direct domain needs one exact name. Remove the wildcard.";
  return isHostname(hostname) ? null : "Use a full hostname, such as play.example.org.";
};

export const CloudflareZone = Schema.Struct({
  id: Ids.IntegrationId,
  name: Schema.String,
  address: Schema.String,
});
export type CloudflareZone = typeof CloudflareZone.Type;

export const cloudflareZones = (
  integrations: ReadonlyArray<Gateway.Integration>,
): ReadonlyArray<CloudflareZone> =>
  integrations
    .filter(({ kind, hasCredential }) => kind === "cloudflare" && hasCredential)
    .map(({ id, name, address }) => ({ id, name, address }));

const isInZone = (hostname: string, zone: string) => {
  const name = hostname.replace(/^\*\./u, "");
  const apex = normalHostname(zone);
  return name === apex || name.endsWith(`.${apex}`);
};

export const zoneChoices = (
  zones: ReadonlyArray<CloudflareZone> | null,
  hostname: string,
  current: Ids.IntegrationId | null,
) => {
  const choices = (zones ?? [])
    .filter(({ id, address }) => id === current || isInZone(hostname, address))
    .map(({ id, name, address }) => ({ value: id, label: `${name} (${address})` }));
  return current === null || choices.some(({ value }) => value === current)
    ? choices
    : [...choices, { value: current, label: "Current integration" }];
};

const compressed = (address: string) =>
  URL.parse(`http://[${address}]`)?.hostname.slice(1, -1) ?? address;

export const addressRecords = (
  name: string,
  addresses: ReadonlyArray<string>,
): ReadonlyArray<DnsRecord> => {
  const trimmed = addresses.map((address) => address.trim());
  const v4 = trimmed.find((address) => /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(address));
  const v6 = trimmed.find((address) => address.includes(":"));
  return [
    ...(v4 === undefined ? [] : [{ type: "A", name, value: v4 } as const]),
    ...(v6 === undefined
      ? []
      : [{ type: "AAAA", name, value: compressed(v6.replaceAll(/^\[|\]$/gu, "")) } as const]),
  ];
};

export const domainRecords = (
  { hostname, verification }: Pick<Gateway.HttpDomain, "hostname" | "verification">,
  addresses: ReadonlyArray<string>,
): ReadonlyArray<DnsRecord> => [
  ...addressRecords(hostname, addresses),
  ...(verification.verifiedAt === null
    ? [{ type: "TXT", name: verification.name, value: verification.value } as const]
    : []),
];

export const DnsDraft = {
  integration: Schema.String,
  provisionDns: Schema.Boolean,
  proxied: Schema.Boolean,
  originLock: Schema.Boolean,
};

interface DnsDraft {
  readonly integration: string;
  readonly provisionDns: boolean;
  readonly proxied: boolean;
  readonly originLock: boolean;
}

export const NO_DNS: DnsDraft = {
  integration: "",
  provisionDns: false,
  proxied: false,
  originLock: false,
};

const decodeIntegration = Schema.decodeUnknownOption(Ids.IntegrationId);
const integrationIn = (typed: string) => Option.getOrNull(decodeIntegration(typed));

export const settledDns = (
  { integration, provisionDns, proxied, originLock }: DnsDraft,
  choices: ReadonlyArray<{ readonly value: string }>,
) => {
  const dnsIntegrationId = choices.some(({ value }) => value === integration)
    ? integrationIn(integration)
    : null;
  const keepsRecords = dnsIntegrationId !== null && provisionDns;
  return {
    dnsIntegrationId,
    provisionDns: keepsRecords,
    proxied: keepsRecords && proxied,
    originLock,
  };
};
export type SettledDns = ReturnType<typeof settledDns>;

export const dnsProblem = (hostname: string, dns: SettledDns) => {
  if (isWildcard(hostname) && dns.dnsIntegrationId === null)
    return "A wildcard domain needs a Cloudflare integration to issue its certificate.";
  return dns.originLock && dns.provisionDns && !dns.proxied
    ? "Origin lock needs the Cloudflare proxy. Turn on the proxy or turn off origin lock."
    : null;
};

const RouteDraft = Schema.Struct({
  key: Schema.Finite,
  path: Schema.String,
  portId: Schema.String,
  stripPrefix: Schema.Boolean,
});
export type RouteDraft = typeof RouteDraft.Type;

export const DomainEditDraft = Schema.Struct({
  ...DnsDraft,
  mode: Schema.Literals(["proxy", "redirect"]),
  to: Schema.String,
  status: Gateway.RedirectStatus,
  preservePath: Schema.Boolean,
  routes: Schema.Array(RouteDraft),
});
export type DomainEditDraft = typeof DomainEditDraft.Type;

export const domainEditDraftOf = (domain: Gateway.HttpDomain): DomainEditDraft => ({
  integration: domain.dnsIntegrationId ?? "",
  provisionDns: domain.provisionDns,
  proxied: domain.proxied,
  originLock: domain.originLock,
  mode: domain.redirect === null ? "proxy" : "redirect",
  to: domain.redirect?.to ?? "",
  status: domain.redirect?.status ?? 308,
  preservePath: domain.redirect?.preservePath ?? true,
  routes: domain.routes.map(({ path, portId, stripPrefix }, key) => ({
    key,
    path,
    portId,
    stripPrefix,
  })),
});

const decodePort = Schema.decodeUnknownOption(Ids.PortId);

const routingOf = (draft: DomainEditDraft) => {
  if (draft.mode === "redirect") {
    const { status, preservePath } = draft;
    return { redirect: { to: draft.to.trim(), status, preservePath }, routes: [] };
  }
  return {
    redirect: null,
    routes: DomainRouting.byPrecedence(
      draft.routes.flatMap(({ path, portId, stripPrefix }) =>
        Option.match(decodePort(portId), {
          onNone: () => [],
          onSome: (port) => [{ path, portId: port, stripPrefix }],
        }),
      ),
    ),
  };
};

const sameJson = Schema.toEquivalence(
  Schema.Struct({
    redirect: Schema.NullOr(Gateway.DomainRedirect),
    routes: Schema.Array(Gateway.DomainPathRoute),
  }),
);

export const domainUpdateOf = (
  domain: Gateway.HttpDomain,
  draft: DomainEditDraft,
  dns: SettledDns,
): Gateway.DomainUpdate => {
  const routing = routingOf(draft);
  const before = {
    redirect: domain.redirect,
    routes: domain.routes.map(({ path, portId, stripPrefix }) => ({ path, portId, stripPrefix })),
  };
  const keepsRedirect = sameJson({ ...before, routes: [] }, { ...routing, routes: [] });
  const keepsRoutes = sameJson({ ...before, redirect: null }, { ...routing, redirect: null });
  return {
    ...(dns.dnsIntegrationId === domain.dnsIntegrationId
      ? {}
      : { dnsIntegrationId: dns.dnsIntegrationId }),
    ...(dns.provisionDns === domain.provisionDns ? {} : { provisionDns: dns.provisionDns }),
    ...(dns.proxied === domain.proxied ? {} : { proxied: dns.proxied }),
    ...(dns.originLock === domain.originLock ? {} : { originLock: dns.originLock }),
    ...(keepsRedirect ? {} : { redirect: routing.redirect }),
    ...(keepsRoutes ? {} : { routes: [...routing.routes] }),
  };
};

export const routingProblems = (hostname: string, draft: DomainEditDraft) => {
  if (draft.mode === "redirect") {
    const to = draft.to.trim();
    if (to === "") return { unfinished: "Enter the URL to redirect to.", refused: null };
    const { status, preservePath } = draft;
    return {
      unfinished: null,
      refused: DomainRouting.redirectProblem(hostname, { to, status, preservePath }) ?? null,
    };
  }
  if (draft.routes.some(({ path }) => path === ""))
    return { unfinished: "Enter a path for every route.", refused: null };
  return {
    unfinished: draft.routes.some(({ portId }) => portId === "")
      ? "Pick a port for every route."
      : null,
    refused: DomainRouting.routesProblem(draft.routes) ?? null,
  };
};
