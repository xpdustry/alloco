/**
 * Wire schemas for the gateway: organisation DNS integrations, unit domains, and node gateway
 * state. Integration credentials are write-only and never returned.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Actor } from "./Access.ts";
import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";
import * as DiscordIds from "./pure/DiscordIds.ts";
import * as DnsResolvers from "./pure/DnsResolvers.ts";
import { Name, Revision, listingChoices } from "./Scalars.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Hostname = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)).annotate({
  description:
    "A DNS hostname. Prefix with `*.` to claim a wildcard (requires an HTTP port and a Cloudflare DNS integration).",
});

export const IntegrationKind = Schema.Literals(["cloudflare", "git", "s3", "registry", "discord"])
  .annotate({
    identifier: "IntegrationKind",
    description:
      "`cloudflare` issues DNS-01 certificates and manages DNS records; `git` lets builds fetch private repositories; `s3` connects to an S3-compatible object store for backups; `registry` lets the organisation's servers pull private images from an OCI registry; `discord` posts the organisation's problems to a Discord channel through a webhook.",
  })
  .pipe(listingChoices);
export type IntegrationKind = typeof IntegrationKind.Type;

/** Discord's ID, not one of alloco's: a schema named "…Id" is checked as a resource somebody may see. */
export const DiscordSnowflake = Schema.String.check(Schema.isPattern(DiscordIds.PATTERN)).annotate({
  identifier: "DiscordSnowflake",
  description: "The ID of a Discord user or role: 17 to 19 digits, as a string.",
});

export const DiscordPings = Schema.Array(DiscordSnowflake)
  .check(Schema.isMaxLength(DiscordIds.MAX))
  .annotate({ identifier: "DiscordPings", description: "Discord IDs to ping, at most 10." });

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
    "What a `discord` integration sends besides problems, which it always sends: `startsAndStops` of the organisation's servers, and their `deploys`. Both start off. `pingUsers` and `pingRoles` are the Discord IDs a new problem's message pings, at most 10 of each and none at first; its later changes, starts, stops, deploys and tests ping nobody. One left out stays as it was; an empty list pings nobody.",
});

export const DiscordDelivery = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  ok: Schema.Boolean,
  detail: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "DiscordDelivery",
  description: "The last message sent to the webhook: whether Discord took it, and why not.",
});
export type DiscordDelivery = typeof DiscordDelivery.Type;

export const DiscordState = Schema.Struct({
  ...DiscordSends,
  lastDelivery: Schema.NullOr(DiscordDelivery),
  stopped: Schema.Boolean.annotate({
    description:
      "Discord refused the webhook (deleted, or its URL is wrong): nothing is sent until a new URL is saved or a test goes through.",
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
    "An external service configured for the organisation. For `cloudflare`, `address` is the single zone its token manages (validated for `Zone:Read` on save; `DNS:Edit` is also required to write records). For `git`, it is the `https://host[/path]` prefix allowed for private builds. For `s3`, it is the `http://` or `https://` endpoint origin without a path. For `registry`, it is the registry's `host[:port]` as image references name it (`docker.io` for Docker Hub); an organisation holds at most one per registry. For `discord`, it is the webhook's id: its URL is the credential. `accessKeyId` applies only to `s3`, `username` only to `registry`, `discord` only to `discord`. Credentials are write-only and never returned (`hasCredential` reports whether one is set).",
});
export type Integration = typeof Integration.Type;

const Credential = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
  description:
    "Write-only: sealed when stored, never returned. For `s3`, the secret access key; for `registry`, the password or access token; for `discord`, the webhook URL (`https://discord.com/api/webhooks/<id>/<token>`, optionally with `?thread_id=`).",
});

const AccessKeyId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
  description: "The S3 access key id: required for `s3`, refused for other kinds.",
});

const Username = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
  description: "The registry username: required for `registry`, refused for other kinds.",
});

const Address = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)).annotate({
  description:
    "Required, except for `discord`, which takes none: its webhook URL is the credential.",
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
    "A new `credential`, `accessKeyId` or `username` replaces the old one; leaving it out keeps it.",
});
export type IntegrationUpdate = typeof IntegrationUpdate.Type;

export const IntegrationList = Schema.Struct({
  cursor: Cursor,
  integrations: Schema.Array(Integration),
}).annotate({ identifier: "IntegrationList" });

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
    "Why a claim counts as its owner's. `txt`: its own TXT record was published. `cloudflare`: a Cloudflare integration of the claim's organisation holds the hostname in an active zone. `zone`: the organisation proved the hostname's zone at its apex. `org_override`: a node admin approved the hostname for the organisation (see `OrgDomainVerification.approvedDomains`). `first_claim`: verified under the former `first_claim_wins` node policy, which no longer exists; no claim is verified this way any more. `manual`: a node admin verified this one claim without proof, which only a name another project holds or a zone another organisation proved refuses.",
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
      "What the method rested on: the proven zone (`zone`), the Cloudflare zone (`cloudflare`), or the approved domain matching the hostname (`org_override`); `null` otherwise.",
  }),
  by: Schema.NullOr(Actor).annotate({
    description: "The node admin who verified the claim without proof; `null` unless `manual`.",
  }),
  zoneRecord: Schema.NullOr(DnsTxtRecord).annotate({
    description:
      "The organisation's own TXT record at the apex of the hostname's zone: publishing it once proves the whole zone, for this claim and every later one of the organisation beneath it. `null` when the hostname is itself a public suffix.",
  }),
}).annotate({
  identifier: "DomainVerification",
  description:
    "How the claim's DNS is shown to be its owner's. The TXT record at `name` reading `value` proves this one claim: `_alloco-verify.` in front of the hostname, without its `*.`. `zoneRecord` proves its whole zone instead. Neither is needed when `method` could be established another way. Until `verifiedAt`, the claim holds nothing: another project may claim the same name, and the first verified keeps it and drops the others. Once verified, a claim stays verified: its records may be deleted.",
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
  /** Failure reason reported by the gateway; `null` unless `state` is `failed`. */
  reason: Schema.NullOr(Schema.String),
  notAfter: Schema.NullOr(Schema.DateTimeUtcFromString),
  issuer: Schema.NullOr(Schema.String),
  /** Timestamp of the last gateway check; `null` before the first check since startup. */
  checkedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "DomainCertificate",
  description:
    "The certificate the gateway serves for an active domain. One domain's failure leaves every other domain and the panel served.",
});
export type DomainCertificate = typeof DomainCertificate.Type;

export const DomainDnsWarning = Schema.Struct({
  /** Timestamp when periodic DNS checks first saw the record stop pointing here. */
  since: Schema.DateTimeUtcFromString,
  detail: Schema.String,
}).annotate({
  identifier: "DomainDnsWarning",
  description:
    "An active domain whose DNS moved away. The route stays, so a brief DNS change does not take the site down; the claim is not revoked.",
});
export type DomainDnsWarning = typeof DomainDnsWarning.Type;

export const DnsResolver = Schema.Struct({
  kind: Schema.Literals(["authoritative", "recursive"]),
  server: Schema.String,
  name: Schema.NullOr(Schema.String),
  zone: Schema.NullOr(Schema.String),
  // A check stored before the field existed holds none.
  reason: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}).annotate({
  identifier: "DnsResolver",
  description:
    "The DNS server at IP address `server` that gave an answer. `authoritative`: one of the nameservers of `zone`, named `name`, asked directly, so the answer is what the zone holds now. `recursive`: one of the node's fallback resolvers, whose answer may be minutes old; `reason` says why no nameserver of the zone answered in its stead (`null` otherwise). A nameserver is only ever asked at a globally routable address: one whose name resolves into a private, loopback, link-local or reserved range is never contacted, and `reason` names it.",
});
export type DnsResolver = typeof DnsResolver.Type;

export const DomainCheckRecord = Schema.Struct({
  type: Schema.Literals(["A", "AAAA", "TXT", "zone"]),
  value: Schema.String,
  matches: Schema.Boolean,
}).annotate({
  identifier: "DomainCheckRecord",
  description:
    "One record a check found, and whether it is one the check expected. An `A` or `AAAA` record that does not match points somewhere other than this node or Cloudflare's edge. `zone` is a Cloudflare zone's status.",
});
export type DomainCheckRecord = typeof DomainCheckRecord.Type;

export const ZoneName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,252}$/u),
).annotate({
  identifier: "ZoneName",
  description: "A zone as alloco names one: a lowercase registrable domain such as `example.com`.",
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
    "One thing a domain check looked at. `address`: the hostname's `A`/`AAAA` records, which must all be this node's or Cloudflare's edge (`points_elsewhere` names each one that is not in `found`). `txt`: the claim's verification record. `zone_txt`: the organisation's record at the zone apex. `cloudflare`: the zone as the organisation's Cloudflare integration sees it. `missing`: nothing is published at `name`. `wrong_value`: records are there, none of them `expected`. `lookup_failed`: nobody could be asked, and `error` says why; `resolver` is who answered otherwise. `found` keeps at most 32 of the records published at `name`, those that do not match first, each value cut to 512 characters and ended with `…`; `omitted` counts the records left out. Record values, `error` and the resolver's `name` are what DNS or the provider said, character for character: escape control and text-direction characters before showing them on a terminal.",
});
export type DomainCheck = typeof DomainCheck.Type;

export const DomainCheckWarning = Schema.Struct({
  code: Schema.Literals(["origin_lock_unproxied"]),
  source: Schema.Literals(["provider", "dns"]),
  detail: Schema.String,
}).annotate({
  identifier: "DomainCheckWarning",
  description:
    "Something a check noticed that serves visitors badly without stopping the claim. `origin_lock_unproxied`: origin lock is on, yet the hostname resolves straight to this node, so visitors are refused with 403. `source` says how it is known: `provider` when the record alloco itself keeps at Cloudflare is DNS-only, `dns` when it is inferred from what the hostname resolved to.",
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
    "What the latest DNS check of the domain looked at and found. `summary` says in one sentence where the domain stands and what it still waits for; control and text-direction characters in what it quotes are spelled `\\u{hex}`.",
});
export type DomainLastCheck = typeof DomainLastCheck.Type;

export const DnsState = Schema.Literals(["pending", "synced", "conflict", "failed"]).annotate({
  identifier: "DnsState",
  description:
    "`pending` until alloco writes the records, `synced` while Cloudflare matches desired state, `conflict` when a pre-existing record not created by alloco occupies the name (alloco never modifies it), or `failed` when Cloudflare refused or was unreachable (retried automatically). A `direct` domain that does not hold its hostname yet reports `failed` until Cloudflare calls its integration's zone `active` (asked again every minute), and `conflict` while another organisation's proven zone or another project's domain holds the name.",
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
      "`301` and `308` are permanent (browsers and search engines remember them), `302` and `307` temporary. `307` and `308` keep the request's method and body; `301` and `302` may turn a `POST` into a `GET`.",
  })
  .pipe(listingChoices);
export type RedirectStatus = typeof RedirectStatus.Type;

export const DomainRedirect = Schema.Struct({
  to: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)).annotate({
    description:
      "Absolute `https://` or `http://` URL with a host, in printable ASCII without `{`, `}` or `\\`, and never on the domain's own hostname. alloco keeps it as browsers read it: scheme and host in lower case, a default port dropped, other unsafe characters percent-encoded. A bare host keeps or leaves out its trailing `/` as given.",
  }),
  status: RedirectStatus,
  preservePath: Schema.Boolean.annotate({
    description:
      "Appends the request's path and query to `to` (whose trailing `/` is dropped), so `old.example/a?b` goes to `new.example/a?b`. `to` then holds no `?` or `#`.",
  }),
}).annotate({
  identifier: "DomainRedirect",
  description:
    "Answers every request to the domain with a redirect instead of proxying it, such as an apex to its `www.` name or an old name to a new one. The domain is still verified and served over HTTPS, and origin lock still applies.",
});
export type DomainRedirect = typeof DomainRedirect.Type;

const RoutePath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
  description:
    "A path prefix ending in `/*`, such as `/api/*`: it matches `/api` and everything beneath it, without regard to case. Segments hold letters, digits and `-._~!$&'()+,;=:@`; `.` and `..` are refused, as is `/*`, which is the domain's own port.",
});

export const DomainPathRoute = Schema.Struct({
  path: RoutePath,
  portId: Ids.PortId.annotate({
    description:
      "An HTTP port of any unit of the domain's organisation that the caller may change the network of.",
  }),
  stripPrefix: Schema.Boolean.annotate({
    description:
      "Removes the prefix before proxying, so `/api/users` reaches the port as `/users`.",
  }),
}).annotate({
  identifier: "DomainPathRoute",
  description:
    "Sends requests under `path` to another HTTP port. The longest matching prefix wins; everything else goes to the domain's own port.",
});
export type DomainPathRoute = typeof DomainPathRoute.Type;

export const DomainRoute = Schema.Struct({
  ...DomainPathRoute.fields,
  unitId: Ids.UnitId,
}).annotate({
  identifier: "DomainRoute",
  description: "A path route as stored, with the unit owning its port.",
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
    "Whether this is the unit's primary domain, its `ALLOCO_DOMAIN`: the one selected, else the earliest `http` domain, else the earliest `direct` one. Only an exact `http` hostname supplies `ALLOCO_URL`.",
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
    description: "`null` while the domain proxies to its port.",
  }),
  routes: Schema.Array(DomainRoute).annotate({
    description: "Path prefixes sent to other HTTP ports, in the order the gateway tries them.",
  }),
  verification: DomainVerification,
  certificate: DomainCertificate,
  dnsWarning: Schema.NullOr(DomainDnsWarning),
  lastCheck: Schema.NullOr(DomainLastCheck).annotate({
    description: "`null` until the domain's DNS was first checked.",
  }),
  ...DomainTimes,
}).annotate({
  identifier: "HttpDomain",
  description:
    "An HTTPS hostname routed by the gateway to one of a unit's HTTP ports. One of a unit's domains, of either kind, is `primary`. `routeRevision` increments when gateway routing changes. When `provisionDns` is enabled, alloco manages the `A`/`AAAA` records (optionally `proxied` through Cloudflare's edge) and verification `TXT` record at Cloudflare; `dns` reports their status (`null` when disabled).",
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
    "A hostname attached to a unit's published TCP or UDP port, reached at `hostname:hostPort`. alloco manages DNS-only `A`/`AAAA` records pointing at the node's public addresses through the Cloudflare integration (`dns` reports their status). The domain holds its hostname, and alloco writes its records, once Cloudflare has called the integration's zone `active`: a zone merely added to a Cloudflare account shows nothing. Until then it waits, `dns` says what for, it keeps no other domain off the hostname, and it is deleted once another project's domain of an overlapping name is verified. What it holds it keeps, whatever becomes of the zone. Changing the public port keeps the domain attached; unpublishing or deleting the port, or deleting the unit, deletes the domain and any records alloco created.",
});
export type DirectDomain = typeof DirectDomain.Type;

export const Domain = Schema.Union([HttpDomain, DirectDomain]).annotate({
  identifier: "Domain",
  description:
    "A hostname attached to a unit port, discriminated by `kind`: `http` for an HTTP port served over HTTPS by the gateway, or `direct` for a published TCP/UDP port. One domain holds a hostname across the node, beside the panel hostname: an `http` domain once verified, a `direct` one once its zone was active.",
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
        "Replaces the domain's path routes (`[]` removes them all). At most 32, each `path` once.",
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
    "Claims a hostname on `portId`; the port determines the domain kind. On an HTTP port (`http`): `dnsIntegrationId` enables DNS-01 certificate issuance via an organisation Cloudflare integration, `originLock` restricts traffic to Cloudflare's edge, `provisionDns` (requires `dnsIntegrationId`) lets alloco manage DNS records, and `proxied` (requires `provisionDns`) enables Cloudflare proxying; all default to off. `redirect` answers every request with a redirect instead of proxying to the port, and `routes` sends path prefixes to other HTTP ports of the organisation (not both; neither by default). `originLock` with `provisionDns` requires `proxied`: a DNS-only record sends visitors straight to the node, which the lock refuses. On a published TCP/UDP port (`direct`): the hostname must be exact (no `*.`) inside the zone of the required Cloudflare `dnsIntegrationId`, and outside any zone another organisation proved; `originLock`, `proxied`, `redirect`, `routes`, and `provisionDns: false` are rejected. Cloudflare is asked at once whether that zone is `active`, and the answer is in the returned domain's `dns`.",
});
export type DomainClaim = typeof DomainClaim.Type;

export const DomainUpdate = Schema.Struct({
  ...DomainFlags,
  primary: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description:
        "Makes this non-wildcard domain the unit's primary domain, its `ALLOCO_DOMAIN` and, on an `http` domain, `ALLOCO_URL`, which the unit reads on its next start. Routing and DNS records stay as they are. To change it, make another domain primary.",
    }),
  ),
}).annotate({
  identifier: "DomainUpdate",
  description:
    "Updates domain settings; what is left out stays. On an `http` domain, disabling `provisionDns` deletes only the DNS records alloco created, `redirect: null` turns a redirect back into proxying, `routes` replaces every path route. A redirect and path routes exclude each other: set one while clearing the other. On a `direct` domain, only switching to another Cloudflare `dnsIntegrationId` whose zone contains the hostname and `primary` are allowed (`dnsIntegrationId: null`, `originLock`, `proxied`, `redirect`, `routes`, and `provisionDns: false` are rejected). `primary: true` makes a domain of either kind the unit's primary domain.",
});
export type DomainUpdate = typeof DomainUpdate.Type;

export const DomainList = Schema.Struct({
  cursor: Cursor,
  domains: Schema.Array(Domain),
  routedPortIds: Schema.optionalKey(
    Schema.Array(Ids.PortId).annotate({
      description:
        "Ports of this unit targeted by HTTP path routes, including routes on domains owned by other units. Older nodes omit this field.",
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
    "`synced`: the gateway was read back at `checkedAt` running exactly what the node holds. `pending`: it was not, and a push is on its way or retrying. `rejected`: the gateway refused it and keeps serving what it ran. `unreachable`: its admin socket has answered nothing since `unreachableSince`; alloco restarts a gateway it manages, up to three times in a row.",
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
    "The hostname the panel is served at; no unit may claim it. `dnsIntegrationId` issues its certificate through DNS-01 with any organisation's Cloudflare integration whose zone holds it, so the panel can sit behind Cloudflare's proxy; `originLock` then refuses requests from outside Cloudflare's edge. Both are left as they are when omitted, and cleared with `hostname: null`.",
});
export type PanelHostname = typeof PanelHostname.Type;

const ResolverList = Schema.Array(
  Schema.String.check(Schema.isMaxLength(DnsResolvers.MAX_LENGTH)),
).check(Schema.isMinLength(1), Schema.isMaxLength(DnsResolvers.MAX));

export const DomainSettings = Schema.Struct({
  dnsResolvers: ResolverList.annotate({
    description:
      "IP addresses of the recursive resolvers a domain check falls back to, in order, when a zone's own nameservers cannot be asked. Never the host's own resolver. Any address a resolver can listen on is taken, a private one included; the unspecified address, a multicast address and the IPv4 broadcast address are refused.",
  }),
  revision: Revision,
}).annotate({
  identifier: "DomainSettings",
  description: "How this node looks up the DNS of domain claims.",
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
      "An exact hostname (`example.org`, approving that name alone) or a wildcard suffix (`*.example.org`, approving every name beneath `example.org` at any depth, but not `example.org` itself: list both to approve both). Written in punycode (`xn--`) form; case and a trailing dot are ignored. A public suffix, or a wildcard over one, is refused.",
  },
);

export const OrgDomainVerification = Schema.Struct({
  organisationId: Ids.OrgId,
  approvedDomains: Schema.Array(Schema.String).annotate({
    description:
      "Domains a node admin approved for the organisation, sorted: a claim of a name one of them approves is verified as soon as it is made, without a TXT record (method `org_override`). The claim's DNS is still checked and shown.",
  }),
  zoneRecordValue: Schema.String.annotate({
    description:
      "The value of the organisation's own TXT record. Published at `_alloco-verify.` in front of a zone's apex, it proves that zone for every claim of the organisation.",
  }),
  zones: Schema.Array(ProvenZone),
  revision: Count,
  updatedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "OrgDomainVerification",
  description:
    "How an organisation's domain claims are verified: the domains a node admin approved for it, and the `zones` it has proven, whose names need no further proof. No approval lets it take a name another organisation holds, or a name in a zone another organisation has proven or holds active at Cloudflare through an integration. A zone merely added to a Cloudflare account, which Cloudflare does not call `active`, stops nothing, but it may become active at any moment: alloco keeps the status Cloudflare last gave each integration's zone, asks again when a claim depends on an `active` older than five minutes or on any other answer older than a minute, and lets the claim go without proof only once Cloudflare has answered for every such zone. `revision` is `0` until the approved domains were first set.",
});
export type OrgDomainVerification = typeof OrgDomainVerification.Type;

export const OrgDomainVerificationUpdate = Schema.Struct({
  revision: Count,
  approvedDomains: Schema.Array(ApprovedDomain).check(Schema.isMaxLength(64)),
}).annotate({
  identifier: "OrgDomainVerificationUpdate",
  description:
    "Takes `node.settings` on the node. Replaces the organisation's approved domains with `approvedDomains` (at most 64, duplicates merged). Removing a domain unverifies no claim already verified through it.",
});
export type OrgDomainVerificationUpdate = typeof OrgDomainVerificationUpdate.Type;

export const MAX_ACCESS_LOG_LIMIT = 1000;

export const AccessLogStatus = Schema.String.check(
  Schema.isPattern(/^[1-5](?:xx|XX|\d\d)$/u),
).annotate({
  identifier: "AccessLogStatus",
  description: "One status (`404`) or a class of them (`5xx`).",
});

export const AccessLogHost = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(253),
  Schema.isPattern(/^[A-Za-z0-9.*-]+$/u),
).annotate({
  identifier: "AccessLogHost",
  description:
    "Only requests to this domain, ignoring case and any port; `*.example.com` takes its subdomains.",
});

export const AccessLogCursor = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[LR]\d{1,15}\.\d{1,15}$/u),
).annotate({
  identifier: "AccessLogCursor",
  description: "Where the previous page stopped: its `next`.",
});

export const AccessLogRequest = Schema.Struct({
  at: Schema.DateTimeUtcFromString.annotate({ description: "When the gateway answered it." }),
  method: Schema.String,
  host: Schema.String,
  uri: Schema.String.annotate({
    description:
      "Path and query. Values of query parameters that carry credentials read `REDACTED`.",
  }),
  status: Count.annotate({ description: "`0` if the client left before an answer." }),
  durationMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  bytes: Count.annotate({ description: "Bytes of the response body." }),
  clientIp: Schema.NullOr(Schema.String).annotate({
    description: "The client's address, behind Cloudflare too; `null` if the gateway logged none.",
  }),
}).annotate({
  identifier: "AccessLogRequest",
  description: "One HTTP request the gateway routed to the unit.",
});
export type AccessLogRequest = typeof AccessLogRequest.Type;

export const AccessLogPage = Schema.Struct({
  requests: Schema.Array(AccessLogRequest),
  next: Schema.NullOr(AccessLogCursor).annotate({
    description:
      "Pass as `cursor` to read on, older. A page may come back short, even empty, with a `next`: a read scans at most 64 MiB of log. `null` once nothing older is kept.",
  }),
}).annotate({
  identifier: "AccessLogPage",
  description:
    "HTTP requests the gateway routed to a unit's domains, newest first, from the gateway's access log: the current 25 MiB file and up to five before it, those kept a week, shared by every domain on the node. Requests from before the node named each request's unit in its log are not found.",
});
export type AccessLogPage = typeof AccessLogPage.Type;

/** One request a line, as agents and the CLI read it: `time method host+path status duration bytes client-ip`. */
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
