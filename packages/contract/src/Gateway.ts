import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import * as DiscordIds from "./DiscordIds.ts";
import * as DnsResolvers from "./DnsResolvers.ts";
import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { Name, Revision, listingChoices } from "./Scalars.ts";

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
  description: "DNS hostname. Prefix with `*.` for wildcard (needs HTTP port and Cloudflare DNS).",
});

export const IntegrationKind = Schema.Literals(["cloudflare", "git", "s3", "registry", "discord"])
  .annotate({
    identifier: "IntegrationKind",
  })
  .pipe(listingChoices);
export type IntegrationKind = typeof IntegrationKind.Type;

export const DiscordSnowflake = Schema.String.check(Schema.isPattern(DiscordIds.PATTERN)).annotate({
  identifier: "DiscordSnowflake",
  description: "Discord user or role ID (17 to 19 digits).",
});

export const DiscordPings = Schema.Array(DiscordSnowflake)
  .check(Schema.isMaxLength(DiscordIds.MAX))
  .annotate({
    identifier: "DiscordPings",
    description: "Up to 10 Discord user or role IDs.",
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
    "Discord notification settings. Alerts are always sent; `startsAndStops` and `deploys` default to false. `pingUsers`/`pingRoles` ping on new alerts only; omitted fields stay and `[]` pings nobody.",
});

export const DiscordDelivery = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  ok: Schema.Boolean,
  detail: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "DiscordDelivery",
});

export const DiscordState = Schema.Struct({
  ...DiscordSends,
  lastDelivery: Schema.NullOr(DiscordDelivery),
  stopped: Schema.Boolean.annotate({
    description: "True when Discord rejected the webhook. Paused until URL update or passing test.",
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
    "`address`: Cloudflare zone (`Zone:Read`; `DNS:Edit` to write records), Git `https://host[/path]`, S3 `http(s)://` origin, OCI registry `host[:port]` (`docker.io` for Docker Hub, one per registry per org), or Discord webhook ID. `accessKeyId` is for `s3`, `username` for `registry`, `discord` for `discord`. Credentials are write-only.",
});
export type Integration = typeof Integration.Type;

const Credential = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
  description:
    "Write-only, encrypted at rest. S3 secret key, registry password/token, Cloudflare API token, Git token, or Discord webhook URL.",
});

const AccessKeyId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
  description: "Required for `s3`, rejected for other kinds.",
});

const Username = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
  description: "Required for `registry`, rejected for other kinds.",
});

const Address = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)).annotate({
  description: "Required for all kinds except `discord` (omit; webhook URL goes in `credential`).",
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
  description: "Supplied fields replace existing values; omitted fields stay.",
});
export type IntegrationUpdate = typeof IntegrationUpdate.Type;

export const IntegrationList = Schema.Struct({
  cursor: Cursor,
  integrations: Schema.Array(Integration),
}).annotate({ identifier: "IntegrationList" });

export const OrganisationIntegrationList = Schema.Struct({
  cursor: Cursor,
  organisations: Schema.Array(
    Schema.Struct({
      organisationId: Ids.OrgId,
      integrations: IntegrationList.fields.integrations,
    }),
  ),
}).annotate({ identifier: "OrganisationIntegrationList" });

export const AcmeState = Schema.Literals(["waiting_for_dns", "active"]).annotate({
  identifier: "AcmeState",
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
    "Ownership proof: `txt` (per-claim TXT), `cloudflare` (org Cloudflare zone), `zone` (zone apex TXT), `org_override` (admin-approved), `first_claim` (legacy), `manual` (admin verified).",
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
      "Matched zone or pattern for `zone`, `cloudflare`, or `org_override`; else `null`.",
  }),
  by: Schema.NullOr(Actor).annotate({
    description: "Admin who verified manually, or `null`.",
  }),
  zoneRecord: Schema.NullOr(DnsTxtRecord).annotate({
    description: "Zone-apex TXT record that proves the whole zone, or `null` for public suffixes.",
  }),
}).annotate({
  identifier: "DomainVerification",
  description:
    "Publish TXT `name` = `value` (or `zoneRecord` for the whole zone). Until `verifiedAt` is set, the hostname is not reserved and another project may claim it. TXT records can be removed once verified.",
});
export type DomainVerification = typeof DomainVerification.Type;

const CertificateState = Schema.Literals(["pending", "active", "failed"]).annotate({
  identifier: "CertificateState",
});

export const DomainCertificate = Schema.Struct({
  state: CertificateState,
  reason: Schema.NullOr(Schema.String),
  notAfter: Schema.NullOr(Schema.DateTimeUtcFromString),
  issuer: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "DomainCertificate",
});
export type DomainCertificate = typeof DomainCertificate.Type;

const DomainDnsWarning = Schema.Struct({
  since: Schema.DateTimeUtcFromString,
  detail: Schema.String,
}).annotate({
  identifier: "DomainDnsWarning",
  description: "Active domain DNS no longer points to this node; the route stays active.",
});

export const DnsResolver = Schema.Struct({
  kind: Schema.Literals(["authoritative", "recursive"]),
  server: Schema.String,
  name: Schema.NullOr(Schema.String),
  zone: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}).annotate({
  identifier: "DnsResolver",
  description:
    "DNS server IP that answered. `recursive` falls back when authoritative lookup failed (`reason`).",
});
export type DnsResolver = typeof DnsResolver.Type;

const DomainCheckRecord = Schema.Struct({
  type: Schema.Literals(["A", "AAAA", "TXT", "zone"]),
  value: Schema.String,
  matches: Schema.Boolean,
}).annotate({
  identifier: "DomainCheckRecord",
});

export const ZoneName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,252}$/u),
).annotate({
  identifier: "ZoneName",
  description: "Lowercase DNS zone name such as `example.com`.",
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
    "`found` keeps up to 32 records (mismatches first, truncated at 512 chars); `omitted` counts the rest. Escape control/bidi chars before terminal output.",
});
export type DomainCheck = typeof DomainCheck.Type;

export const DomainCheckWarning = Schema.Struct({
  code: Schema.Literals(["origin_lock_unproxied"]),
  source: Schema.Literals(["provider", "dns"]),
  detail: Schema.String,
}).annotate({
  identifier: "DomainCheckWarning",
  description:
    "`origin_lock_unproxied`: origin lock is on while the hostname resolves directly to this node (causes 403).",
});
export type DomainCheckWarning = typeof DomainCheckWarning.Type;

export const DomainLastCheck = Schema.Struct({
  checkedAt: Schema.DateTimeUtcFromString,
  summary: Schema.String,
  checks: Schema.Array(DomainCheck),
  warnings: Schema.Array(DomainCheckWarning),
}).annotate({
  identifier: "DomainLastCheck",
});
export type DomainLastCheck = typeof DomainLastCheck.Type;

export const DnsState = Schema.Literals(["pending", "synced", "conflict", "failed"]).annotate({
  identifier: "DnsState",
  description:
    "Cloudflare DNS state. `conflict`: unmanaged record or another project owns the hostname. `failed`: provider error or inactive zone.",
});
export type DnsState = typeof DnsState.Type;

export const DnsProvisioning = Schema.Struct({
  state: DnsState,
  detail: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "DnsProvisioning",
});

export const RedirectStatus = Schema.Literals([301, 302, 307, 308])
  .annotate({
    identifier: "RedirectStatus",
    description:
      "`301`/`308` permanent; `302`/`307` temporary. `307`/`308` preserve method and body.",
  })
  .pipe(listingChoices);
export type RedirectStatus = typeof RedirectStatus.Type;

export const DomainRedirect = Schema.Struct({
  to: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)).annotate({
    description: "Absolute `http://` or `https://` URL on a different hostname.",
  }),
  status: RedirectStatus,
  preservePath: Schema.Boolean.annotate({
    description: "Appends incoming path and query to `to` (requires `to` to omit `?` and `#`).",
  }),
}).annotate({
  identifier: "DomainRedirect",
  description: "Redirects all requests instead of proxying to the port.",
});
export type DomainRedirect = typeof DomainRedirect.Type;

const RoutePath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
  description: "Case-insensitive prefix ending in `/*` (e.g. `/api/*`; rejects bare `/*`).",
});

export const DomainPathRoute = Schema.Struct({
  path: RoutePath,
  portId: Ids.PortId.annotate({
    description: "Target HTTP port in the same org (needs `network.write`).",
  }),
  stripPrefix: Schema.Boolean.annotate({
    description: "Removes matched prefix before forwarding.",
  }),
}).annotate({
  identifier: "DomainPathRoute",
  description: "Longest matching prefix wins; unmatched requests go to the primary port.",
});
export type DomainPathRoute = typeof DomainPathRoute.Type;

export const DomainRoute = Schema.Struct({
  ...DomainPathRoute.fields,
  unitId: Ids.UnitId,
}).annotate({
  identifier: "DomainRoute",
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
  description: "Supplies `ALLOCO_DOMAIN` (and `ALLOCO_URL` for exact `http` domains).",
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
  redirect: Schema.NullOr(DomainRedirect),
  routes: Schema.Array(DomainRoute),
  verification: DomainVerification,
  certificate: DomainCertificate,
  dnsWarning: Schema.NullOr(DomainDnsWarning),
  lastCheck: Schema.NullOr(DomainLastCheck),
  ...DomainTimes,
}).annotate({
  identifier: "HttpDomain",
  description:
    "HTTPS domain routed to an HTTP port. `provisionDns` manages Cloudflare A/AAAA and TXT records.",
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
    "DNS-only A/AAAA hostname for a published TCP/UDP port (`hostname:hostPort`), managed via Cloudflare. Unpublishing or deleting the port or unit deletes the domain and its managed DNS records.",
});
export type DirectDomain = typeof DirectDomain.Type;

export const Domain = Schema.Union([HttpDomain, DirectDomain]).annotate({
  identifier: "Domain",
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
      description: "Replaces all path routes (`[]` clears). Up to 32 unique paths.",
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
    "Port type chooses `http` vs `direct`. For `http`: `dnsIntegrationId` enables DNS-01; `originLock` restricts to Cloudflare IPs; `provisionDns` (needs `dnsIntegrationId`) manages DNS; `proxied` (needs `provisionDns`, required with `originLock`+`provisionDns`) enables Cloudflare proxy; `redirect` and `routes` are mutually exclusive. For `direct`: exact hostname inside `dnsIntegrationId` zone; only `dnsIntegrationId` and `provisionDns: true` allowed.",
});
export type DomainClaim = typeof DomainClaim.Type;

export const DomainUpdate = Schema.Struct({
  ...DomainFlags,
  primary: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description: "Sets as primary domain (`ALLOCO_DOMAIN`/`ALLOCO_URL`) on next start.",
    }),
  ),
}).annotate({
  identifier: "DomainUpdate",
  description:
    "Omitted fields stay. For `http`: `provisionDns: false` removes managed records; `redirect: null` restores proxying; `redirect` and `routes` are mutually exclusive. For `direct`: only `dnsIntegrationId` and `primary: true` are allowed.",
});
export type DomainUpdate = typeof DomainUpdate.Type;

export const DomainList = Schema.Struct({
  cursor: Cursor,
  domains: Schema.Array(Domain),
  routedPortIds: Schema.optionalKey(
    Schema.Array(Ids.PortId).annotate({
      description: "Unit ports targeted by HTTP path routes, including from other units.",
    }),
  ),
}).annotate({ identifier: "DomainList" });

export const ProjectDomainList = Schema.Struct({
  cursor: Cursor,
  domains: Schema.Array(Domain),
}).annotate({ identifier: "ProjectDomainList" });

const GatewayError = Schema.Struct({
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
    "`synced`: desired config live. `pending`: push queued. `rejected`: Caddy rejected update (serves previous config). `unreachable`: admin socket down (restarts up to 3 times).",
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
    "Live state read back from Caddy. `appliedRevision` is `null` if no node config is loaded.",
});
export type GatewayStatus = typeof GatewayStatus.Type;

export const PanelHostname = Schema.Struct({
  hostname: Schema.NullOr(Hostname),
  dnsIntegrationId: Schema.optionalKey(Schema.NullOr(Ids.IntegrationId)),
  originLock: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "PanelHostname",
  description: "Reserved panel hostname. Omitted fields stay; `hostname: null` clears all fields.",
});
export type PanelHostname = typeof PanelHostname.Type;

const ResolverList = Schema.Array(
  Schema.String.check(Schema.isMaxLength(DnsResolvers.MAX_LENGTH)),
).check(Schema.isMinLength(1), Schema.isMaxLength(DnsResolvers.MAX));

export const DomainSettings = Schema.Struct({
  dnsResolvers: ResolverList.annotate({
    description: "Ordered fallback recursive resolver IPs when authoritative nameservers fail.",
  }),
  revision: Revision,
}).annotate({
  identifier: "DomainSettings",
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

const ApprovedDomain = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)).annotate(
  {
    description:
      "Exact hostname or wildcard suffix (`*.example.org`, subdomains only). Public suffixes rejected.",
  },
);

export const OrgDomainVerification = Schema.Struct({
  organisationId: Ids.OrgId,
  approvedDomains: Schema.Array(Schema.String).annotate({
    description: "Admin-approved domains verified immediately as `org_override`.",
  }),
  zoneRecordValue: Schema.String.annotate({
    description: "Publish at `_alloco-verify.<zone>` to prove the whole zone for this org.",
  }),
  zones: Schema.Array(ProvenZone),
  revision: Count,
  updatedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "OrgDomainVerification",
  description: "`revision` is `0` until `approvedDomains` is first saved.",
});
export type OrgDomainVerification = typeof OrgDomainVerification.Type;

export const OrgDomainVerificationUpdate = Schema.Struct({
  revision: Count,
  approvedDomains: Schema.Array(ApprovedDomain).check(Schema.isMaxLength(64)),
}).annotate({
  identifier: "OrgDomainVerificationUpdate",
  description:
    "Replaces approved domains (up to 64). Needs `node.settings`. Removing a domain does not unverify existing claims.",
});
export type OrgDomainVerificationUpdate = typeof OrgDomainVerificationUpdate.Type;

export const MAX_ACCESS_LOG_LIMIT = 1000;

export const AccessLogStatus = Schema.String.check(
  Schema.isPattern(/^[1-5](?:xx|XX|\d\d)$/u),
).annotate({
  identifier: "AccessLogStatus",
  description: "Exact status (`404`) or class (`5xx`).",
});

export const AccessLogHost = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(253),
  Schema.isPattern(/^[A-Za-z0-9.*-]+$/u),
).annotate({
  identifier: "AccessLogHost",
  description: "Hostname filter (prefix `*.` for subdomains).",
});

export const AccessLogCursor = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[LR]\d{1,15}\.\d{1,15}$/u),
).annotate({
  identifier: "AccessLogCursor",
  description: "Pagination cursor from `next`.",
});

export const AccessLogRequest = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  method: Schema.String,
  host: Schema.String,
  uri: Schema.String.annotate({
    description: "Path and query (credential parameters redacted).",
  }),
  status: Count.annotate({
    description: "HTTP status, or `0` if client disconnected.",
  }),
  durationMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  bytes: Count,
  clientIp: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "AccessLogRequest",
});
export type AccessLogRequest = typeof AccessLogRequest.Type;

export const AccessLogPage = Schema.Struct({
  requests: Schema.Array(AccessLogRequest),
  next: Schema.NullOr(AccessLogCursor).annotate({
    description:
      "Pass as `cursor` for older requests. May be non-null on short/empty pages (64 MiB scan cap).",
  }),
}).annotate({
  identifier: "AccessLogPage",
  description:
    "Newest first, from rotated gateway logs (25 MiB current + up to 5 archives, 7 days).",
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
