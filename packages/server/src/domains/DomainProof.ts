/**
 * Who a hostname belongs to. A claim is served once one of these shows it is its organisation's:
 * its own TXT record, the organisation's TXT record at the zone's apex, an active Cloudflare zone
 * of the organisation, a domain a node admin approved for it, or a node admin's word. A zone an
 * organisation proved keeps every other one out, unless that one's own record is live there now.
 */
import {
  Access,
  ApprovedDomains,
  DnsWarnings,
  type Events,
  type Gateway,
  type HistoryVerbs,
  Ids,
} from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { type Actor, actorKey } from "#access/PrincipalLoader.ts";
import { type Detail, fileHistory } from "#ops/HistoryEntries.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { type Claim, claimsGone, type HttpClaim } from "./DomainRows.ts";
import * as Hostnames from "./Hostnames.ts";

export interface Proof {
  readonly method: Gateway.VerificationMethod;
  /** The proven zone, the Cloudflare zone, or the approved domain it rests on. */
  readonly zone: string | null;
}

type Named = Pick<Claim, "orgId" | "hostname">;

/** An integration's zone as it was read: a new token or address raises its revision. */
const CloudflareZone = Schema.Struct({
  id: Ids.IntegrationId,
  zone: Schema.String,
  revision: Schema.Int,
  credential: Ids.SecretVersionId,
});
export type CloudflareZone = typeof CloudflareZone.Type;

const selectCloudflareZones = (orgs: ReadonlyArray<Ids.OrgId>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT organisation_id AS org, id, address AS zone, revision,
        credential_secret_version_id AS credential
      FROM integration
      WHERE kind = 'cloudflare' AND ${sql.in("organisation_id", orgs)}
        AND credential_secret_version_id IS NOT NULL
      ORDER BY length(address) DESC, id
    `.pipe(Rows.all(Schema.Struct({ ...CloudflareZone.fields, org: Ids.OrgId }))),
  );

const zonesCovering = (
  zones: Effect.Success<ReturnType<typeof selectCloudflareZones>>,
  { orgId, hostname }: Named,
): ReadonlyArray<CloudflareZone> =>
  zones
    .filter(({ org, zone }) => org === orgId && Hostnames.covers(zone, hostname))
    .map(Struct.omit(["org"]));

export const cloudflareZones = (orgId: Ids.OrgId, hostname: string) =>
  Effect.map(selectCloudflareZones([orgId]), (zones) => zonesCovering(zones, { orgId, hostname }));

const Approval = Schema.Struct({
  hostnames: Schema.fromJsonString(Schema.Array(Schema.String)),
  revision: Schema.Int,
  updatedAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
});

const selectApprovals = (orgs: ReadonlyArray<Ids.OrgId>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT organisation_id AS org, hostnames_json AS hostnames, revision, updated_at AS updatedAt
      FROM domain_approval WHERE ${sql.in("organisation_id", orgs)}
    `.pipe(Rows.all(Schema.Struct({ ...Approval.fields, org: Ids.OrgId }))),
  );

export const approvalOf = (org: Ids.OrgId) =>
  Effect.map(selectApprovals([org]), ([row]): typeof Approval.Type =>
    row === undefined ? { hostnames: [], revision: 0, updatedAt: null } : Struct.omit(row, ["org"]),
  );

const ProvenZone = Schema.Struct({ zone: Schema.String, org: Ids.OrgId });

const selectProvenZones = (zones: ReadonlyArray<string>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT zone, organisation_id AS org FROM domain_zone WHERE ${sql.in("zone", zones)}
    `.pipe(Rows.all(ProvenZone)),
  );

/** What the node's own records say of claims, with nothing asked of DNS or Cloudflare. */
export const readFacts = Effect.fn("DomainProof.readFacts")(function* (
  claims: ReadonlyArray<Named>,
) {
  const orgs = Arr.dedupe(claims.map(({ orgId }) => orgId));
  const zones = claims.flatMap(({ hostname }) => Hostnames.zoneOf(hostname) ?? []);
  const proven = yield* selectProvenZones(Arr.dedupe(zones));
  const approvals = yield* selectApprovals(orgs);
  const cloudflare = yield* selectCloudflareZones(orgs);
  return (claim: Named) => {
    const { orgId, hostname } = claim;
    const zone = Hostnames.zoneOf(hostname);
    const holder = proven.find((each) => each.zone === zone);
    const foreign = holder !== undefined && holder.org !== orgId;
    const hostnames = approvals.find(({ org }) => org === orgId)?.hostnames ?? [];
    const approval = foreign ? undefined : ApprovedDomains.approving(hostnames, hostname);
    const standing: Proof | null =
      holder?.org === orgId
        ? { method: "zone", zone }
        : approval === undefined
          ? null
          : { method: "org_override", zone: approval };
    return {
      zone,
      /** Why nothing but a live proof of its own serves the claim. */
      foreign: foreign ? `Another organisation has proven ${zone}.` : null,
      /** Served whatever its DNS says. */
      approved: approval !== undefined,
      standing,
      cloudflare: zonesCovering(cloudflare, claim),
    };
  };
});

export const factsOf = (claim: Named) =>
  Effect.map(readFacts([claim]), (factsAt) => factsAt(claim));

/** Matches the stored names that `hostname` equals, covers or is covered by. */
const overlaps = (column: "d.hostname" | "value", hostname: string) =>
  ReadSql.useSync((sql) => {
    const name = Hostnames.withoutWildcard(hostname);
    const stored = sql(column);
    const covering = Arr.map(Hostnames.ancestry(name), (zone) => `*.${zone}`);
    return sql.or([
      sql`${stored} = ${hostname}`,
      sql.in(column, covering),
      ...(name === hostname ? [] : [sql`${stored} = ${name}`, sql`${stored} GLOB ${`*.${name}`}`]),
    ]);
  });

const Overlap = Schema.Struct({
  id: Ids.DomainClaimId,
  unitId: Ids.UnitId,
  projectId: Ids.ProjectId,
  hostname: Schema.String,
});

/** The claims of other projects at an overlapping name that hold it, or that only wait for it. */
export const overlapping = Effect.fnUntraced(function* (
  { hostname, projectId }: Pick<Claim, "hostname" | "projectId">,
  state: "held" | "waiting",
) {
  const sql = yield* ReadSql;
  return yield* sql`
    SELECT d.id, p.unit_id AS unitId, u.project_id AS projectId, d.hostname FROM domain_claim d
    JOIN unit_port p ON p.id = d.port_id
    JOIN unit u ON u.id = p.unit_id
    WHERE u.project_id != ${projectId} AND (${yield* overlaps("d.hostname", hostname)})
      AND (d.verified_at IS NOT NULL OR d.held_at IS NOT NULL) = ${state === "held" ? 1 : 0}
    ORDER BY d.hostname, d.id
  `.pipe(Rows.all(Overlap));
});

/** Why a proven claim must still wait: the name is held, or Caddy may still route it elsewhere. */
export const blockerOf = Effect.fn("DomainProof.blockerOf")(function* (claim: Claim) {
  const sql = yield* ReadSql;
  if ((yield* overlapping(claim, "held")).length > 0) return "taken" as const;
  const fenced = yield* sql`
    SELECT value FROM gateway_fence
    WHERE kind = 'hostname' AND (${yield* overlaps("value", claim.hostname)})
  `;
  return fenced.length > 0 ? ("releasing" as const) : null;
});

/** Deletes the claims that only waited for a name `claim` now holds. */
export const supersede = Effect.fn("DomainProof.supersede")(function* (claim: Claim, now: number) {
  const sql = yield* WriteSql;
  const waiting = yield* overlapping(claim, "waiting");
  for (const { id } of waiting) yield* sql`DELETE FROM domain_claim WHERE id = ${id}`;
  return claimsGone(waiting, now);
});

export const file = (
  actor: Actor,
  scope: Events.EventScope,
  verb: HistoryVerbs.Verb,
  detail: Detail,
  at: number,
) => fileHistory({ scope, actor: actorKey(actor), verb, detail, at });

/** Serves a waiting claim, and says what else that changed. */
export const activate = Effect.fn("DomainProof.activate")(function* (
  claim: HttpClaim,
  proof: Proof,
  served: { readonly by: Access.Actor | null; readonly pointing: boolean; readonly now: number },
) {
  const sql = yield* WriteSql;
  const { by, pointing, now } = served;
  yield* sql`
    UPDATE domain_claim
    SET acme_state = 'active', verified_at = ${now}, verification_method = ${proof.method},
      verification_zone = ${proof.zone}, verification_by = ${by},
      dns_lost_at = ${pointing ? null : now},
      dns_lost_detail = ${pointing ? null : DnsWarnings.NOT_POINTING},
      route_revision = route_revision + 1, updated_at = ${now}
    WHERE id = ${claim.id}
  `;
  return yield* supersede(claim, now);
});

export const fileApproved = (actor: Actor, claim: HttpClaim, proof: Proof, now: number) =>
  proof.method === "org_override"
    ? Effect.map(
        file(
          actor,
          Access.unitScope(claim.unitId),
          "domain.verified.approved",
          { domainId: claim.id, hostname: claim.hostname, approvedDomain: proof.zone },
          now,
        ),
        Arr.of,
      )
    : Effect.succeed([]);
