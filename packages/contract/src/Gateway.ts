/**
 * Wire schemas for the gateway: organisation DNS integrations, unit domains, and node gateway
 * state. Integration credentials are write-only and never returned.
 */
import * as Schema from "effect/Schema";

import { Cursor } from "./Events.ts";
import * as Ids from "./Ids.ts";
import { Name, Revision } from "./Scalars.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Hostname = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)).annotate({
  description:
    "A DNS hostname. Prefix with `*.` to claim a wildcard (requires an HTTP port and a Cloudflare DNS integration).",
});

export const IntegrationKind = Schema.Literals(["cloudflare", "git", "s3"]).annotate({
  identifier: "IntegrationKind",
  description:
    "`cloudflare` issues DNS-01 certificates and manages DNS records; `git` lets builds fetch private repositories; `s3` connects to an S3-compatible object store for backups.",
});
export type IntegrationKind = typeof IntegrationKind.Type;

export const Integration = Schema.Struct({
  id: Ids.IntegrationId,
  organisationId: Ids.OrgId,
  name: Name,
  kind: IntegrationKind,
  address: Schema.String,
  accessKeyId: Schema.NullOr(Schema.String),
  hasCredential: Schema.Boolean,
  revision: Revision,
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
}).annotate({
  identifier: "Integration",
  description:
    "An external service configured for the organisation. For `cloudflare`, `address` is the single zone its token manages (validated for `Zone:Read` on save; `DNS:Edit` is also required to write records). For `git`, it is the `https://host[/path]` prefix allowed for private builds. For `s3`, it is the `http://` or `https://` endpoint origin without a path. `accessKeyId` applies only to `s3`. Credentials are write-only and never returned (`hasCredential` reports whether one is set).",
});
export type Integration = typeof Integration.Type;

const Credential = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
  description: "Write-only: sealed when stored, never returned. For `s3`, the secret access key.",
});

const AccessKeyId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
  description: "The S3 access key id: required for `s3`, refused for other kinds.",
});

export const IntegrationCreate = Schema.Struct({
  name: Name,
  kind: IntegrationKind,
  address: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253)),
  accessKeyId: Schema.optionalKey(AccessKeyId),
  credential: Credential,
}).annotate({ identifier: "IntegrationCreate" });
export type IntegrationCreate = typeof IntegrationCreate.Type;

export const IntegrationUpdate = Schema.Struct({
  revision: Revision,
  name: Schema.optionalKey(Name),
  address: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253))),
  accessKeyId: Schema.optionalKey(AccessKeyId),
  credential: Schema.optionalKey(Credential),
}).annotate({
  identifier: "IntegrationUpdate",
  description:
    "A new `credential` or `accessKeyId` replaces the old one; leaving either out keeps it.",
});
export type IntegrationUpdate = typeof IntegrationUpdate.Type;

export const IntegrationList = Schema.Struct({
  cursor: Cursor,
  integrations: Schema.Array(Integration),
}).annotate({ identifier: "IntegrationList" });

export const AcmeState = Schema.Literals(["waiting_for_dns", "active"]).annotate({
  identifier: "AcmeState",
  description:
    "`waiting_for_dns` until the name resolves to this node and its verification TXT record is published, then `active`.",
});
export type AcmeState = typeof AcmeState.Type;

export const DomainVerification = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  verifiedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
}).annotate({
  identifier: "DomainVerification",
  description:
    "The TXT record at `name` reading `value` that proves the claim's DNS is its owner's: `_alloco-verify.` in front of the hostname, without its `*.`. Until `verifiedAt`, the claim holds nothing: another project may claim the same name, and the first to prove it keeps it and drops the others.",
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
  /** Timestamp when periodic DNS checks first saw the record stop pointing here or lose its proof. */
  since: Schema.DateTimeUtcFromString,
  detail: Schema.String,
}).annotate({
  identifier: "DomainDnsWarning",
  description:
    "An active domain whose DNS moved away, or whose verification TXT record was deleted. The route stays, so a brief DNS change does not take the site down; the claim is not revoked.",
});
export type DomainDnsWarning = typeof DomainDnsWarning.Type;

export const DnsState = Schema.Literals(["pending", "synced", "conflict", "failed"]).annotate({
  identifier: "DnsState",
  description:
    "`pending` until alloco writes the records, `synced` while Cloudflare matches desired state, `conflict` when a pre-existing record not created by alloco occupies the name (alloco never modifies it), or `failed` when Cloudflare refused or was unreachable (retried automatically).",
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
  verification: DomainVerification,
  certificate: DomainCertificate,
  dnsWarning: Schema.NullOr(DomainDnsWarning),
  ...DomainTimes,
}).annotate({
  identifier: "HttpDomain",
  description:
    "An HTTPS hostname routed by the gateway to one of a unit's HTTP ports. The unit's first `http` domain is its primary domain (`ALLOCO_DOMAIN` and `ALLOCO_URL`). `routeRevision` increments when gateway routing changes. When `provisionDns` is enabled, alloco manages the `A`/`AAAA` records (optionally `proxied` through Cloudflare's edge) and verification `TXT` record at Cloudflare; `dns` reports their status (`null` when disabled).",
});
export type HttpDomain = typeof HttpDomain.Type;

export const DirectDomain = Schema.Struct({
  ...DomainIdentity,
  kind: Schema.Literal("direct"),
  dnsIntegrationId: Ids.IntegrationId,
  dns: DnsProvisioning,
  ...DomainTimes,
}).annotate({
  identifier: "DirectDomain",
  description:
    "A hostname attached to a unit's published TCP or UDP port, reached at `hostname:hostPort`. alloco manages DNS-only `A`/`AAAA` records pointing at the node's public addresses through the Cloudflare integration (`dns` reports their status). Changing the public port keeps the domain attached; unpublishing or deleting the port, or deleting the unit, deletes the domain and any records alloco created.",
});
export type DirectDomain = typeof DirectDomain.Type;

export const Domain = Schema.Union([HttpDomain, DirectDomain]).annotate({
  identifier: "Domain",
  description:
    "A hostname attached to a unit port, discriminated by `kind`: `http` for an HTTP port served over HTTPS by the gateway, or `direct` for a published TCP/UDP port. Each hostname is unique across all domains and the panel hostname.",
});
export type Domain = typeof Domain.Type;

const DomainSettings = {
  dnsIntegrationId: Ids.IntegrationId.pipe(Schema.NullOr, Schema.optionalKey),
  originLock: Schema.optionalKey(Schema.Boolean),
  provisionDns: Schema.optionalKey(Schema.Boolean),
  proxied: Schema.optionalKey(Schema.Boolean),
};

export const DomainClaim = Schema.Struct({
  portId: Ids.PortId,
  hostname: Hostname,
  ...DomainSettings,
}).annotate({
  identifier: "DomainClaim",
  description:
    "Claims a hostname on `portId`; the port determines the domain kind. On an HTTP port (`http`): `dnsIntegrationId` enables DNS-01 certificate issuance via an organisation Cloudflare integration, `originLock` restricts traffic to Cloudflare's edge, `provisionDns` (requires `dnsIntegrationId`) lets alloco manage DNS records, and `proxied` (requires `provisionDns`) enables Cloudflare proxying; all default to off. On a published TCP/UDP port (`direct`): the hostname must be exact (no `*.`) inside the zone of the required Cloudflare `dnsIntegrationId`; `originLock`, `proxied`, and `provisionDns: false` are rejected.",
});
export type DomainClaim = typeof DomainClaim.Type;

export const DomainUpdate = Schema.Struct(DomainSettings).annotate({
  identifier: "DomainUpdate",
  description:
    "Updates domain settings. On an `http` domain, disabling `provisionDns` deletes only the DNS records alloco created. On a `direct` domain, only switching to another Cloudflare `dnsIntegrationId` whose zone contains the hostname is allowed (`null`, `originLock`, `proxied`, and `provisionDns: false` are rejected).",
});
export type DomainUpdate = typeof DomainUpdate.Type;

export const DomainList = Schema.Struct({
  cursor: Cursor,
  domains: Schema.Array(Domain),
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
    "Live gateway state read back from Caddy rather than last-sent config. `desiredRevision` is the node's target; `appliedRevision` is what Caddy was last seen serving at `checkedAt` (`null` if none of this node's configs are loaded). While they differ, a push is pending or `lastError` explains the failure while Caddy keeps serving the previous config. A reconcile answers a caller who may not read the gateway's settings (one holding Node write but not Node full) with its outcome only: `lastError`, `panelHostname` and `panelDnsIntegrationId` are then `null` and `panelOriginLock` is `false`, whatever they are.",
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
