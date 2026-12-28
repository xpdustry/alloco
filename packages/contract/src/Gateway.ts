import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import { Cursor, cursorList } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { DiscordIds } from "./Ids.ts";
import { Name, Revision, listingChoices } from "./Scalars.ts";

/** What a served `http` claim's warning says when its DNS does not point at the node. */
export const DnsWarnings = {
  MOVED: "DNS no longer points at this node.",
  NOT_POINTING: "DNS does not point at this node yet.",
} as const;

const DNS_IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/u;
const DNS_ZONE = /%[0-9A-Za-z.:-]+$/u;
const DNS_MAPPED = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/u;

const canonicalIpv6 = (address: string) => {
  const bare = address.replace(DNS_ZONE, "");
  if (!/^[\d:.a-f]+$/iu.test(bare) || !URL.canParse(`http://[${bare}]/`)) return undefined;
  return new URL(`http://[${bare}]/`).hostname.slice(1, -1);
};

const unmappedIpv4 = (address: string) => {
  const [, high, low] = DNS_MAPPED.exec(address) ?? [];
  if (high === undefined || low === undefined) return address;
  return [high, low]
    .map((part) => Number.parseInt(part, 16))
    .flatMap((part) => [part >> 8, part & 255])
    .join(".");
};

/** The addresses a domain check may send its DNS questions to, checked alike by the node and the panel. */
export const DnsResolvers = {
  MAX: 4,
  MAX_LENGTH: 45,
  problem: (address: string): string | undefined => {
    const compressed = DNS_IPV4.test(address) ? address : canonicalIpv6(address);
    if (compressed === undefined) return "is not an IP address";
    const read = unmappedIpv4(compressed);
    if (read === "0.0.0.0" || read === "::") return "is the unspecified address";
    if (read === "255.255.255.255") return "is the broadcast address";
    const multicast = read.includes(":")
      ? /^ff[\da-f]{2}:/u.test(read)
      : /^2(?:2[4-9]|3\d)\./u.test(read);
    return multicast ? "is a multicast address" : undefined;
  },
};

const normalizeApprovedDomain = (input: string) => {
  const trimmed = input.trim().toLowerCase();
  return trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
};

const isWildcardDomain = (entry: string) => entry.startsWith("*.");

const approvesDomain = (entry: string, hostname: string) => {
  const name = normalizeApprovedDomain(hostname);
  const approved = normalizeApprovedDomain(entry);
  if (!isWildcardDomain(approved)) return name === approved;
  const suffix = approved.slice(1);
  return name.length > suffix.length && name.endsWith(suffix);
};

/** Domains a node admin approved for an organisation: its claims of them are verified without proof. */
export const ApprovedDomains = {
  MAX_ENTRIES: 64,
  normalize: normalizeApprovedDomain,
  isWildcard: isWildcardDomain,
  approves: approvesDomain,
  approving: (entries: ReadonlyArray<string>, hostname: string) => {
    let found: string | undefined;
    for (const entry of entries.map(normalizeApprovedDomain)) {
      if (!approvesDomain(entry, hostname)) continue;
      if (!isWildcardDomain(entry)) return entry;
      if (found === undefined || entry.length > found.length) found = entry;
    }
    return found;
  },
};

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const MAX_HOSTNAME_LENGTH = 253;

export const verificationName = (hostname: string) =>
  `_alloco-verify.${hostname.replace(/^\*\./u, "")}`;
export const probeName = (hostname: string) => hostname.replace(/^\*\./u, "alloco-dns-check.");

export const fitsVerification = (hostname: string) =>
  verificationName(hostname).length <= MAX_HOSTNAME_LENGTH &&
  probeName(hostname).length <= MAX_HOSTNAME_LENGTH;

const Hostname = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_HOSTNAME_LENGTH),
).annotate({
  description:
    "A DNS hostname. Prefix with `*.` to claim a wildcard (requires an HTTP port and a Cloudflare DNS integration).",
});

export const IntegrationKind = Schema.Literals(["cloudflare", "git", "s3", "registry", "discord"])
  .annotate({
    identifier: "IntegrationKind",
    description:
      "External service provider kind. `cloudflare` manages DNS records and DNS-01 certificates. `git` authenticates private repository builds. `s3` connects to S3-compatible backup storage. `registry` authenticates private OCI image pulls. `discord` sends notifications to a Discord webhook.",
  })
  .pipe(listingChoices);
export type IntegrationKind = typeof IntegrationKind.Type;

export const DiscordSnowflake = Schema.String.check(Schema.isPattern(DiscordIds.PATTERN)).annotate({
  identifier: "DiscordSnowflake",
  description: "Discord user or role ID (17 to 19 digits as a string).",
});

export const DiscordPings = Schema.Array(DiscordSnowflake)
  .check(Schema.isMaxLength(DiscordIds.MAX))
  .annotate({
    identifier: "DiscordPings",
    description: "Up to 10 Discord user or role IDs to ping.",
  });

const DiscordSends = {
  startsAndStops: Schema.Boolean,
  deploys: Schema.Boolean,
  pingUsers: DiscordPings,
  pingRoles: DiscordPings,
};

const DiscordChoices = Schema.Struct({
  startsAndStops: Schema.optionalKey(DiscordSends.startsAndStops),
  deploys: Schema.optionalKey(DiscordSends.deploys),
  pingUsers: Schema.optionalKey(DiscordSends.pingUsers),
  pingRoles: Schema.optionalKey(DiscordSends.pingRoles),
}).annotate({
  identifier: "DiscordChoices",
  description:
    "Notification preferences for a `discord` integration. Alerts are always sent. Enable `startsAndStops` or `deploys` for additional server events (both default to false). `pingUsers` and `pingRoles` specify up to 10 IDs pinged on new alerts only; omitted fields keep their values and empty lists ping nobody.",
});

export const DiscordDelivery = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  ok: Schema.Boolean,
  detail: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "DiscordDelivery",
  description: "Most recent webhook delivery attempt, indicating success or failure reason.",
});
export type DiscordDelivery = typeof DiscordDelivery.Type;

export const DiscordState = Schema.Struct({
  ...DiscordSends,
  lastDelivery: Schema.NullOr(DiscordDelivery),
  stopped: Schema.Boolean.annotate({
    description:
      "True when Discord rejected the webhook (deleted or invalid URL). Delivery stays paused until a new URL is saved or a test succeeds.",
  }),
}).annotate({ identifier: "DiscordState" });
export type DiscordState = typeof DiscordState.Type;

export const Integration = Schema.Struct({
  id: Ids.IntegrationId,
  organisationId: Ids.OrgId,
  name: Name,
  kind: IntegrationKind,
  address: Schema.String,
  accessKeyId: Schema.NullOr(Schema.String),
  username: Schema.NullOr(Schema.String),
  hasCredential: Schema.Boolean,
  discord: Schema.NullOr(DiscordState),
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Integration",
  description:
    "External service configured for an organisation. `address` is the Cloudflare zone (token checked for `Zone:Read`; `DNS:Edit` required to write records), Git `https://host[/path]` prefix, S3 `http(s)://` origin without a path, OCI registry `host[:port]` (`docker.io` for Docker Hub; at most one per registry per organisation), or Discord webhook ID. `accessKeyId` applies only to `s3`, `username` only to `registry`, and `discord` only to `discord`. Credentials are write-only and never returned.",
});
export type Integration = typeof Integration.Type;

const Credential = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
  description:
    "Write-only credential encrypted at rest and never returned. S3 secret access key, registry password or token, Cloudflare API token, Git token, or Discord webhook URL (`https://discord.com/api/webhooks/<id>/<token>`, optionally with `?thread_id=`).",
});

const AccessKeyId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
  description: "S3 access key ID. Required for `s3`, rejected for other kinds.",
});

const Username = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
  description: "Registry username. Required for `registry`, rejected for other kinds.",
});

const Address = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)).annotate({
  description:
    "Service target address. Required for all kinds except `discord`, which must omit it because its webhook URL is sent in `credential`.",
});

export const IntegrationCreate = Schema.Struct({
  name: Name,
  kind: IntegrationKind,
  address: Schema.optionalKey(Address),
  accessKeyId: Schema.optionalKey(AccessKeyId),
  username: Schema.optionalKey(Username),
  discord: Schema.optionalKey(DiscordChoices),
  credential: Credential,
}).annotate({ identifier: "IntegrationCreate" });
export type IntegrationCreate = typeof IntegrationCreate.Type;

export const IntegrationUpdate = Schema.Struct({
  revision: Revision,
  name: Schema.optionalKey(Name),
  address: Schema.optionalKey(Address),
  accessKeyId: Schema.optionalKey(AccessKeyId),
  username: Schema.optionalKey(Username),
  discord: Schema.optionalKey(DiscordChoices),
  credential: Schema.optionalKey(Credential),
}).annotate({
  identifier: "IntegrationUpdate",
  description:
    "Updates an integration. Supplied `credential`, `accessKeyId`, or `username` values replace existing ones; omitted fields remain unchanged.",
});
export type IntegrationUpdate = typeof IntegrationUpdate.Type;

export const IntegrationList = cursorList("IntegrationList", "integrations", Integration);

export const AcmeState = Schema.Literals(["waiting_for_dns", "active"]).annotate({
  identifier: "AcmeState",
  description:
    "`waiting_for_dns` until the name resolves to this node and its ownership is established (see `DomainVerification`), then `active`.",
});
export type AcmeState = typeof AcmeState.Type;

export const VerificationMethod = Schema.Literals([
  "txt",
  "cloudflare",
  "zone",
  "org_override",
  "first_claim",
  "manual",
]).annotate({
  identifier: "VerificationMethod",
  description:
    "Method that proved domain ownership. `txt`: per-claim TXT record matched. `cloudflare`: an organisation Cloudflare integration manages the active zone. `zone`: the organisation proved the zone apex via TXT record. `org_override`: a node admin pre-approved the domain (`OrgDomainVerification.approvedDomains`). `first_claim`: legacy policy no longer issued. `manual`: verified directly by a node admin.",
});
export type VerificationMethod = typeof VerificationMethod.Type;

export const DnsTxtRecord = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
}).annotate({ identifier: "DnsTxtRecord" });
export type DnsTxtRecord = typeof DnsTxtRecord.Type;

export const DomainVerification = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  verifiedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  method: Schema.NullOr(VerificationMethod),
  zone: Schema.NullOr(Schema.String).annotate({
    description:
      "Matched zone or approved domain pattern for `zone`, `cloudflare`, or `org_override` verification; `null` otherwise.",
  }),
  by: Schema.NullOr(Actor).annotate({
    description: "Node admin who verified the claim manually; `null` unless `method` is `manual`.",
  }),
  zoneRecord: Schema.NullOr(DnsTxtRecord).annotate({
    description:
      "Organisation-level TXT record at the zone apex that verifies the entire zone for future claims. `null` if the hostname is a public suffix.",
  }),
}).annotate({
  identifier: "DomainVerification",
  description:
    "Domain ownership verification status. Publish TXT record `name` = `value` (`_alloco-verify.<hostname>`, with any leading `*.` stripped) to verify this claim, or `zoneRecord` to verify the entire zone. Until `verifiedAt` is set, the claim does not reserve the hostname and will be deleted if another project verifies an overlapping claim first. Once verified, TXT records can be removed.",
});
export type DomainVerification = typeof DomainVerification.Type;

export const CertificateState = Schema.Literals(["pending", "active", "failed"]).annotate({
  identifier: "CertificateState",
  description:
    "Observed TLS certificate status on port 443: `pending` until a valid certificate is served, `active` while valid, or `failed` if issuance failed or the served certificate has expired.",
});
export type CertificateState = typeof CertificateState.Type;

export const DomainCertificate = Schema.Struct({
  state: CertificateState,
  reason: Schema.NullOr(Schema.String),
  notAfter: Schema.NullOr(Schema.DateTimeUtcFromString),
  issuer: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "DomainCertificate",
  description:
    "TLS certificate status served by the gateway for an active domain. Failures on one domain do not affect other domains or the panel.",
});
export type DomainCertificate = typeof DomainCertificate.Type;

export const DomainDnsWarning = Schema.Struct({
  since: Schema.DateTimeUtcFromString,
  detail: Schema.String,
}).annotate({
  identifier: "DomainDnsWarning",
  description:
    "Warning emitted when an active domain's DNS stops pointing to this node. The route stays active so temporary DNS changes do not cause downtime.",
});
export type DomainDnsWarning = typeof DomainDnsWarning.Type;

export const DnsResolver = Schema.Struct({
  kind: Schema.Literals(["authoritative", "recursive"]),
  server: Schema.String,
  name: Schema.NullOr(Schema.String),
  zone: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}).annotate({
  identifier: "DnsResolver",
  description:
    "DNS server (`server` IP) that answered the lookup. `authoritative` queried a nameserver (`name`) for `zone` directly. `recursive` used a fallback resolver because authoritative lookup failed (`reason` explains why). Authoritative nameservers resolving to private, loopback, link-local, or reserved IPs are never contacted.",
});
export type DnsResolver = typeof DnsResolver.Type;

export const DomainCheckRecord = Schema.Struct({
  type: Schema.Literals(["A", "AAAA", "TXT", "zone"]),
  value: Schema.String,
  matches: Schema.Boolean,
}).annotate({
  identifier: "DomainCheckRecord",
  description:
    "Single DNS record or Cloudflare zone status observed during a check, and whether it matched expectations.",
});
export type DomainCheckRecord = typeof DomainCheckRecord.Type;

export const ZoneName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,252}$/u),
).annotate({
  identifier: "ZoneName",
  description: "Lowercase registrable DNS zone name such as `example.com`.",
});

export const DomainCheck = Schema.Struct({
  check: Schema.Literals(["address", "txt", "zone_txt", "cloudflare"]),
  status: Schema.Literals(["ok", "missing", "wrong_value", "points_elsewhere", "lookup_failed"]),
  name: Schema.String,
  expected: Schema.Array(Schema.String),
  found: Schema.Array(DomainCheckRecord),
  resolver: Schema.NullOr(DnsResolver),
  error: Schema.NullOr(Schema.String),
  omitted: Count.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
}).annotate({
  identifier: "DomainCheck",
  description:
    "Single diagnostic check on a domain. `check` identifies the target (`address`, `txt`, `zone_txt`, or `cloudflare`). `status` is `ok`, `missing`, `wrong_value`, `points_elsewhere`, or `lookup_failed` (details in `error`). `found` retains up to 32 records (mismatches first, truncated at 512 chars), with `omitted` counting excluded records. Values reflect raw DNS or provider responses; escape control and bidi characters before printing to a terminal.",
});
export type DomainCheck = typeof DomainCheck.Type;

export const DomainCheckWarning = Schema.Struct({
  code: Schema.Literals(["origin_lock_unproxied"]),
  source: Schema.Literals(["provider", "dns"]),
  detail: Schema.String,
}).annotate({
  identifier: "DomainCheckWarning",
  description:
    "Non-blocking configuration warning. `origin_lock_unproxied` means origin lock is enabled while the hostname resolves directly to this node, causing 403 responses for visitors (`source` indicates whether detected from Cloudflare `provider` config or `dns`).",
});
export type DomainCheckWarning = typeof DomainCheckWarning.Type;

export const DomainLastCheck = Schema.Struct({
  checkedAt: Schema.DateTimeUtcFromString,
  summary: Schema.String,
  checks: Schema.Array(DomainCheck),
  warnings: Schema.Array(DomainCheckWarning),
}).annotate({
  identifier: "DomainLastCheck",
  description:
    "Result of the latest DNS diagnostic check. `summary` states the current status and next required action in one sentence with control and bidi characters escaped as `\\u{hex}`.",
});
export type DomainLastCheck = typeof DomainLastCheck.Type;

export const DnsState = Schema.Literals(["pending", "synced", "conflict", "failed"]).annotate({
  identifier: "DnsState",
  description:
    "Managed Cloudflare DNS record status. `pending`: records not written yet. `synced`: Cloudflare matches desired records. `conflict`: an unmanaged DNS record or another project's verified domain/proven zone already owns the hostname. `failed`: Cloudflare rejected the request, was unreachable, or the zone is not yet `active` (waiting direct zones are retried every minute; regular DNS reconciliation defaults to every 10 minutes).",
});
export type DnsState = typeof DnsState.Type;

export const DnsProvisioning = Schema.Struct({
  state: DnsState,
  detail: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "DnsProvisioning",
  description:
    "Status of DNS records managed by alloco at Cloudflare. On `conflict` or `failed`, `detail` explains how to resolve it.",
});
export type DnsProvisioning = typeof DnsProvisioning.Type;

export const RedirectStatus = Schema.Literals([301, 302, 307, 308])
  .annotate({
    identifier: "RedirectStatus",
    description:
      "HTTP redirect status code. `301` and `308` are permanent; `302` and `307` are temporary. `307` and `308` preserve the request method and body; `301` and `302` may rewrite `POST` to `GET`.",
  })
  .pipe(listingChoices);
export type RedirectStatus = typeof RedirectStatus.Type;

export const DomainRedirect = Schema.Struct({
  to: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)).annotate({
    description:
      "Absolute `http://` or `https://` target URL on a different hostname, using printable ASCII without `{`, `}`, or `\\`. Normalized by lowercasing scheme and host, dropping default ports, and percent-encoding unsafe characters.",
  }),
  status: RedirectStatus,
  preservePath: Schema.Boolean.annotate({
    description:
      "When true, appends the incoming path and query string to `to` (stripping a trailing `/` from `to`). Requires `to` to omit `?` and `#`.",
  }),
}).annotate({
  identifier: "DomainRedirect",
  description:
    "Responds to all requests on this domain with an HTTP redirect instead of proxying to the port. Domain verification, HTTPS, and origin lock still apply.",
});
export type DomainRedirect = typeof DomainRedirect.Type;

const RoutePath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
  description:
    "Case-insensitive path prefix ending in `/*`, such as `/api/*`. Segments may use letters, digits, and `-._~!$&'()+,;=:@`. Rejects `.`, `..`, and bare `/*`.",
});

export const DomainPathRoute = Schema.Struct({
  path: RoutePath,
  portId: Ids.PortId.annotate({
    description:
      "Target HTTP port ID belonging to a unit in the same organisation that the caller has `network.write` permission on.",
  }),
  stripPrefix: Schema.Boolean.annotate({
    description:
      "When true, removes the matched prefix before forwarding (for example, `/api/users` becomes `/users`).",
  }),
}).annotate({
  identifier: "DomainPathRoute",
  description:
    "Routes requests matching `path` to another HTTP port. Longest matching prefix wins; unmatched requests go to the domain's primary port.",
});
export type DomainPathRoute = typeof DomainPathRoute.Type;

export const DomainRoute = Schema.Struct({
  ...DomainPathRoute.fields,
  unitId: Ids.UnitId,
}).annotate({
  identifier: "DomainRoute",
  description: "Stored path route including the unit that owns `portId`.",
});
export type DomainRoute = typeof DomainRoute.Type;

const DomainIdentity = {
  id: Ids.DomainClaimId,
  unitId: Ids.UnitId,
  portId: Ids.PortId,
  hostname: Schema.String,
};

const DomainTimes = {
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
};

const Primary = Schema.Boolean.annotate({
  description:
    "True if this domain supplies `ALLOCO_DOMAIN` (explicitly selected, or the earliest `http` domain, or the earliest `direct` domain). Only exact `http` domains supply `ALLOCO_URL`.",
});

export const HttpDomain = Schema.Struct({
  ...DomainIdentity,
  kind: Schema.Literal("http"),
  acmeState: AcmeState,
  dnsIntegrationId: Schema.NullOr(Ids.IntegrationId),
  originLock: Schema.Boolean,
  provisionDns: Schema.Boolean,
  proxied: Schema.Boolean,
  dns: Schema.NullOr(DnsProvisioning),
  routeRevision: Count,
  primary: Primary,
  redirect: Schema.NullOr(DomainRedirect).annotate({
    description: "Redirect configuration, or `null` when proxying directly to the port.",
  }),
  routes: Schema.Array(DomainRoute).annotate({
    description: "Path prefix routes forwarded to other HTTP ports in evaluation order.",
  }),
  verification: DomainVerification,
  certificate: DomainCertificate,
  dnsWarning: Schema.NullOr(DomainDnsWarning),
  lastCheck: Schema.NullOr(DomainLastCheck).annotate({
    description: "Latest DNS diagnostic check result, or `null` before the first check.",
  }),
  ...DomainTimes,
}).annotate({
  identifier: "HttpDomain",
  description:
    "HTTPS hostname routed by the gateway to a unit's HTTP port. `routeRevision` increments when gateway routing changes. When `provisionDns` is enabled, alloco manages `A`/`AAAA` (optionally `proxied`) and verification `TXT` records at Cloudflare, reported in `dns`.",
});
export type HttpDomain = typeof HttpDomain.Type;

export const DirectDomain = Schema.Struct({
  ...DomainIdentity,
  kind: Schema.Literal("direct"),
  dnsIntegrationId: Ids.IntegrationId,
  dns: DnsProvisioning,
  primary: Primary,
  ...DomainTimes,
}).annotate({
  identifier: "DirectDomain",
  description:
    "Hostname attached to a published TCP or UDP port, reached at `hostname:hostPort`. Alloco manages DNS-only `A`/`AAAA` records pointing at the node's public addresses via Cloudflare (`dns` reports status). The claim reserves the hostname and writes DNS records once Cloudflare marks the zone `active`. While waiting, it does not block other claims and is deleted if another project verifies an overlapping domain. Once reserved, it stays reserved even if the Cloudflare zone status later changes. Changing `hostPort` keeps the domain; unpublishing or deleting the port or unit deletes the domain and its managed DNS records.",
});
export type DirectDomain = typeof DirectDomain.Type;

export const Domain = Schema.Union([HttpDomain, DirectDomain]).annotate({
  identifier: "Domain",
  description:
    "Hostname attached to a unit port: `http` for HTTPS gateway routing or `direct` for a published TCP/UDP port. Each active hostname is reserved uniquely across the node.",
});
export type Domain = typeof Domain.Type;

const DomainFlags = {
  dnsIntegrationId: Ids.IntegrationId.pipe(Schema.NullOr, Schema.optionalKey),
  originLock: Schema.optionalKey(Schema.Boolean),
  provisionDns: Schema.optionalKey(Schema.Boolean),
  proxied: Schema.optionalKey(Schema.Boolean),
  redirect: Schema.optionalKey(Schema.NullOr(DomainRedirect)),
  routes: Schema.optionalKey(
    Schema.Array(DomainPathRoute).check(Schema.isMaxLength(32)).annotate({
      description:
        "Replaces all path routes (pass `[]` to clear). Maximum 32 routes with unique `path` values.",
    }),
  ),
};

export const DomainClaim = Schema.Struct({
  portId: Ids.PortId,
  hostname: Hostname,
  ...DomainFlags,
}).annotate({
  identifier: "DomainClaim",
  description:
    "Claims a hostname on `portId`; the port type determines `http` vs `direct`. For `http` ports: `dnsIntegrationId` enables DNS-01 certificates via Cloudflare, `originLock` restricts traffic to Cloudflare edge IPs, `provisionDns` (requires `dnsIntegrationId`) manages DNS records, and `proxied` (requires `provisionDns`) enables Cloudflare proxying. Enabling both `originLock` and `provisionDns` requires `proxied: true`. `redirect` and `routes` are mutually exclusive. For `direct` ports: `hostname` must be exact (no `*.`) inside the required Cloudflare `dnsIntegrationId` zone and outside zones proven by other organisations; `originLock`, `proxied`, `redirect`, `routes`, and `provisionDns: false` are rejected.",
});
export type DomainClaim = typeof DomainClaim.Type;

export const DomainUpdate = Schema.Struct({
  ...DomainFlags,
  primary: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description:
        "Marks this non-wildcard domain as the unit's primary domain (`ALLOCO_DOMAIN` and, for `http` domains, `ALLOCO_URL`) on the next start. Does not alter routing or DNS records. To switch primary, set `primary: true` on another domain.",
    }),
  ),
}).annotate({
  identifier: "DomainUpdate",
  description:
    "Updates domain settings; omitted fields stay unchanged. For `http` domains, disabling `provisionDns` removes only records created by alloco, `redirect: null` restores proxying, and `routes` replaces all path routes (`redirect` and `routes` are mutually exclusive). For `direct` domains, only switching to another matching Cloudflare `dnsIntegrationId` and setting `primary: true` are allowed. A domain that reserved its hostname moves only once Cloudflare marks the zone of the new integration `active`.",
});
export type DomainUpdate = typeof DomainUpdate.Type;

export const DomainList = Schema.Struct({
  cursor: Cursor,
  domains: Schema.Array(Domain),
  routedPortIds: Schema.optionalKey(
    Schema.Array(Ids.PortId).annotate({
      description:
        "Ports of this unit targeted by HTTP path routes, including routes on domains owned by other units.",
    }),
  ),
}).annotate({ identifier: "DomainList" });

export const GatewayError = Schema.Struct({
  tag: Schema.String,
  detail: Schema.String,
  at: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "GatewayError" });

export const GatewayState = Schema.Literals([
  "synced",
  "pending",
  "rejected",
  "unreachable",
]).annotate({
  identifier: "GatewayState",
  description:
    "Gateway synchronization state. `synced`: Caddy is serving the node's desired config. `pending`: a config push is queued or retrying. `rejected`: Caddy rejected the update and continues serving the previous config. Alloco keeps retrying. `unreachable`: the admin socket has not responded since `unreachableSince`; alloco restarts a managed gateway up to three consecutive times.",
});
export type GatewayState = typeof GatewayState.Type;

export const GatewayStatus = Schema.Struct({
  state: GatewayState,
  desiredRevision: Schema.NullOr(Count),
  appliedRevision: Schema.NullOr(Count),
  appliedHash: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastAppliedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastError: Schema.NullOr(GatewayError),
  failures: Count,
  unreachableSince: Schema.NullOr(Schema.DateTimeUtcFromString),
  panelHostname: Schema.NullOr(Schema.String),
  panelDnsIntegrationId: Schema.NullOr(Ids.IntegrationId),
  panelOriginLock: Schema.Boolean,
}).annotate({
  identifier: "GatewayStatus",
  description:
    "Live gateway state read back from Caddy rather than last-sent config. `desiredRevision` is the node's target; `appliedRevision` is what Caddy was last seen serving at `checkedAt` (`null` if none of this node's configs are loaded). While they differ, a push is pending or `lastError` explains the failure while Caddy keeps serving the previous config.",
});
export type GatewayStatus = typeof GatewayStatus.Type;

export const PanelHostname = Schema.Struct({
  hostname: Schema.NullOr(Hostname),
  dnsIntegrationId: Schema.optionalKey(Schema.NullOr(Ids.IntegrationId)),
  originLock: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "PanelHostname",
  description:
    "Hostname serving the panel; reserved so no unit can claim it. `dnsIntegrationId` enables DNS-01 TLS via a Cloudflare integration covering the hostname, and `originLock` restricts access to Cloudflare edge IPs. Omitted fields remain unchanged; setting `hostname: null` clears all fields.",
});
export type PanelHostname = typeof PanelHostname.Type;

const ResolverList = Schema.Array(
  Schema.String.check(Schema.isMaxLength(DnsResolvers.MAX_LENGTH)),
).check(Schema.isMinLength(1), Schema.isMaxLength(DnsResolvers.MAX));

export const DomainSettings = Schema.Struct({
  dnsResolvers: ResolverList.annotate({
    description:
      "Ordered fallback recursive resolver IP addresses used when authoritative nameservers cannot be reached. Private IPs are allowed; unspecified, multicast, and IPv4 broadcast addresses are rejected.",
  }),
  revision: Revision,
}).annotate({
  identifier: "DomainSettings",
  description: "Node-wide DNS lookup settings for domain verification checks.",
});
export type DomainSettings = typeof DomainSettings.Type;

export const DomainSettingsUpdate = Schema.Struct({
  revision: Revision,
  dnsResolvers: ResolverList,
}).annotate({ identifier: "DomainSettingsUpdate" });
export type DomainSettingsUpdate = typeof DomainSettingsUpdate.Type;

export const ProvenZone = Schema.Struct({
  zone: Schema.String,
  verifiedAt: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "ProvenZone" });
export type ProvenZone = typeof ProvenZone.Type;

const ApprovedDomain = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)).annotate(
  {
    description:
      "Exact hostname (`example.org`) or wildcard suffix (`*.example.org`, matching subdomains at any depth but not the apex). Normalized to lowercase punycode (`xn--`) without trailing dots. Public suffixes are rejected.",
  },
);

export const OrgDomainVerification = Schema.Struct({
  organisationId: Ids.OrgId,
  approvedDomains: Schema.Array(Schema.String).annotate({
    description:
      "Sorted list of admin-approved domains. Matching claims verify immediately as `org_override` without a TXT record, while DNS diagnostics still run.",
  }),
  zoneRecordValue: Schema.String.annotate({
    description:
      "Organisation TXT record value. Publishing it at `_alloco-verify.<zone>` proves the entire zone for all claims in this organisation.",
  }),
  zones: Schema.Array(ProvenZone),
  revision: Count,
  updatedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "OrgDomainVerification",
  description:
    "Domain verification settings and proven zones for an organisation. Approvals cannot override hostnames another organisation has verified or holds, or zones proven or active in another organisation's Cloudflare integration. Approval waits while Cloudflare's status for another organisation's overlapping zone is missing or stale. `revision` is `0` until `approvedDomains` is first saved.",
});
export type OrgDomainVerification = typeof OrgDomainVerification.Type;

export const OrgDomainVerificationUpdate = Schema.Struct({
  revision: Count,
  approvedDomains: Schema.Array(ApprovedDomain).check(Schema.isMaxLength(64)),
}).annotate({
  identifier: "OrgDomainVerificationUpdate",
  description:
    "Replaces the organisation's approved domains (up to 64 unique entries). Requires `node.settings` on `node`. Removing a domain does not unverify existing claims.",
});
export type OrgDomainVerificationUpdate = typeof OrgDomainVerificationUpdate.Type;

export const MAX_ACCESS_LOG_LIMIT = 1000;

export const AccessLogStatus = Schema.String.check(
  Schema.isPattern(/^[1-5](?:xx|XX|\d\d)$/u),
).annotate({
  identifier: "AccessLogStatus",
  description: "Exact HTTP status code (`404`) or status class (`5xx`).",
});

export const AccessLogHost = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(253),
  Schema.isPattern(/^[A-Za-z0-9.*-]+$/u),
).annotate({
  identifier: "AccessLogHost",
  description: "Filter by hostname, ignoring case and port. Prefix with `*.` to match subdomains.",
});

export const AccessLogCursor = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[LR]\d{1,15}\.\d{1,15}$/u),
).annotate({
  identifier: "AccessLogCursor",
  description: "Opaque pagination cursor returned as `next` by the previous page.",
});

export const AccessLogRequest = Schema.Struct({
  at: Schema.DateTimeUtcFromString.annotate({
    description: "Timestamp when the gateway handled the request.",
  }),
  method: Schema.String,
  host: Schema.String,
  uri: Schema.String.annotate({
    description:
      "Request path and query string. Credential query parameter values are replaced with `REDACTED`.",
  }),
  status: Count.annotate({
    description: "HTTP status code, or `0` if the client disconnected before a response.",
  }),
  durationMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  bytes: Count.annotate({ description: "Response body size in bytes." }),
  clientIp: Schema.NullOr(Schema.String).annotate({
    description:
      "Client IP address (resolved behind Cloudflare when proxied), or `null` if unavailable.",
  }),
}).annotate({
  identifier: "AccessLogRequest",
  description: "Single HTTP request routed by the gateway to the unit.",
});
export type AccessLogRequest = typeof AccessLogRequest.Type;

export const AccessLogPage = Schema.Struct({
  requests: Schema.Array(AccessLogRequest),
  next: Schema.NullOr(AccessLogCursor).annotate({
    description:
      "Pass as `cursor` to read older requests. Pages may be short or empty with a non-null `next` because each request scans at most 64 MiB of log files. `null` when no older logs remain.",
  }),
}).annotate({
  identifier: "AccessLogPage",
  description:
    "HTTP requests routed to a unit's domains, newest first. Reads from the gateway's rotated access logs (current 25 MiB file plus up to five archived files retained for 7 days, shared across the node).",
});
export type AccessLogPage = typeof AccessLogPage.Type;

export const accessLogLine = (request: AccessLogRequest): string =>
  [
    DateTime.formatIso(request.at),
    request.method,
    `${request.host}${request.uri}`,
    String(request.status),
    `${request.durationMs}ms`,
    `${request.bytes}B`,
    ...(request.clientIp === null ? [] : [request.clientIp]),
  ].join(" ");
