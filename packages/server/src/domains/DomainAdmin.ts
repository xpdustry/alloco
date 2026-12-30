/** What only a node admin decides: the panel's hostname, and what organisations need not prove. */
import { Access, ApprovedDomains, Gateway, Ids } from "@alloco/contract";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { SESSION_TTL_MS } from "#access/Authenticator.ts";
import { Authorizer } from "#access/Authorizer.ts";
import { actorKey, type Principal } from "#access/PrincipalLoader.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { requireDnsIntegration, taken } from "./ClaimRules.ts";
import * as DomainProof from "./DomainProof.ts";
import {
  claimsGone,
  domainChanged,
  fetchClaim,
  fetchDomain,
  invalid,
  type Reads,
  verificationOf,
  zoneTokenOf,
} from "./DomainRows.ts";
import * as DomainSettings from "./DomainSettings.ts";
import * as GatewaySettings from "./GatewaySettings.ts";
import * as Hostnames from "./Hostnames.ts";
import { RouteSignal } from "./RouteSignal.ts";

const ProvenZone = Schema.Struct({
  zone: Schema.String,
  verifiedAt: Schema.DateTimeUtcFromMillis,
});
const OwnerRow = Schema.Struct({ org: Ids.OrgId });
const IdRow = Schema.Struct({ id: Ids.DomainClaimId });
const PanelOverlap = Schema.Struct({
  id: Ids.DomainClaimId,
  unitId: Ids.UnitId,
  held: Schema.BooleanFromBit,
});

const encodeHostnames = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const verificationSettingsOf = Effect.fn("Domains.verificationSettingsOf")(function* (
  org: Ids.OrgId,
) {
  const sql = yield* ReadSql;
  const { hostnames, revision, updatedAt } = yield* DomainProof.approvalOf(org);
  const token = yield* zoneTokenOf(org);
  const verification: Gateway.OrgDomainVerification = {
    organisationId: org,
    approvedDomains: hostnames,
    zoneRecordValue: verificationOf("", token).value,
    zones: yield* sql`
      SELECT zone, verified_at AS verifiedAt FROM domain_zone
      WHERE organisation_id = ${org} ORDER BY zone
    `.pipe(Rows.all(ProvenZone)),
    revision,
    updatedAt,
  };
  return verification;
});

/** An approval stands for every name beneath it, so none can be given for a shared suffix. */
const approvable = Effect.fnUntraced(function* (input: string) {
  const checked = Hostnames.check(input);
  if ("problem" in checked) return yield* invalid(input, checked.problem);
  if (Hostnames.zoneOf(checked.hostname) === null) {
    return yield* invalid(
      input,
      "A public suffix holds other owners' names, so it cannot be approved. Name a domain beneath it.",
    );
  }
  return checked.hostname;
});

/** Checks the panel's new hostname, and deletes the claims that only waited for it. */
const takePanelHostname = Effect.fn("Domains.takePanelHostname")(function* (input: string) {
  const sql = yield* WriteSql;
  const checked = Hostnames.check(input);
  if ("problem" in checked) return yield* invalid(input, checked.problem);
  if (checked.wildcard) return yield* invalid(input, "The panel needs one exact hostname.");
  const { hostname } = checked;
  const claimed = yield* sql`
    SELECT d.id, p.unit_id AS unitId, (d.verified_at IS NOT NULL OR d.held_at IS NOT NULL) AS held
    FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
    WHERE d.hostname IN (${hostname}, ${`*.${Hostnames.parentOf(hostname)}`})
  `.pipe(Rows.all(PanelOverlap));
  if (claimed.some(({ held }) => held)) {
    return yield* taken(`A domain on this node already holds ${hostname}.`);
  }
  for (const { id } of claimed) yield* sql`DELETE FROM domain_claim WHERE id = ${id}`;
  return { hostname, dropped: claimed };
});

const requirePanelIntegration = Effect.fn("Domains.requirePanelIntegration")(function* (
  id: Ids.IntegrationId,
  hostname: string,
) {
  const sql = yield* ReadSql;
  const { org } = yield* sql`
    SELECT organisation_id AS org FROM integration WHERE id = ${id}
  `.pipe(Rows.oneOr(OwnerRow, () => invalid(hostname, "No integration has this ID.")));
  yield* requireDnsIntegration(org, id, hostname);
});

/**
 * Browsers still send the session of somebody signed in at an address the panel left, to whoever
 * serves it next. Nobody does until those sessions have ended.
 */
const formerPanelsOf = (
  { panelHostname, formerPanels }: GatewaySettings.Settings,
  hostname: string | null,
  now: number,
) =>
  Arr.filter(
    panelHostname === null
      ? formerPanels
      : [...formerPanels, { hostname: panelHostname, until: now + SESSION_TTL_MS }],
    (former) => former.until > now && former.hostname !== hostname,
  );

export const makeDomainAdmin = Effect.fnUntraced(function* (
  checkSoon: (id: Ids.DomainClaimId) => Effect.Effect<void>,
) {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const routeSignal = yield* RouteSignal;
  const reading = yield* Spans.services<Reads>();
  const stored = yield* Effect.orDie(readDb.read(GatewaySettings.read));
  const panel = yield* Ref.make(stored.settings.panelHostname);

  /** Checks again what only waits, of one organisation or of all. */
  const recheck = Effect.fnUntraced(function* (org: Ids.OrgId | null) {
    const sql = yield* ReadSql;
    const waiting = yield* sql`
      SELECT d.id FROM domain_claim d
      JOIN unit_port p ON p.id = d.port_id
      JOIN unit u ON u.id = p.unit_id
      JOIN project j ON j.id = u.project_id
      WHERE d.acme_state = 'waiting_for_dns' AND j.organisation_id = coalesce(${org}, j.organisation_id)
    `.pipe(Rows.all(IdRow));
    return Arr.map(waiting, ({ id }) => checkSoon(id));
  });

  return {
    panelHostname: Ref.get(panel),
    /** Leaves an omitted integration or origin lock as it is; both go with the hostname. */
    setPanelHostname: (principal: Principal, input: Gateway.PanelHostname) =>
      authorizer.run(
        principal,
        "node.settings.update",
        {},
        Effect.fn("Domains.setPanelHostname")(function* () {
          const { hostname, dropped } =
            input.hostname === null
              ? { hostname: null, dropped: [] }
              : yield* takePanelHostname(input.hostname);
          const { settings } = yield* GatewaySettings.read;
          const { dnsIntegrationId = settings.panelDnsIntegrationId } = input;
          if (hostname !== null && dnsIntegrationId !== null) {
            yield* requirePanelIntegration(dnsIntegrationId, hostname);
          }
          const now = yield* Clock.currentTimeMillis;
          const revision = yield* GatewaySettings.write(
            {
              ...settings,
              panelHostname: hostname,
              formerPanels: formerPanelsOf(settings, hostname, now),
              panelDnsIntegrationId: hostname === null ? null : dnsIntegrationId,
              panelOriginLock: hostname !== null && (input.originLock ?? settings.panelOriginLock),
            },
            now,
          );
          return {
            result: revision,
            events: claimsGone(dropped, now),
            hotUpdates: [Ref.set(panel, hostname), routeSignal.wake],
          };
        }),
      ),
    /** Serves a waiting claim on a node admin's word, whatever its DNS says. */
    verify: Effect.fn("Domains.verify")(function* (
      principal: Principal,
      unit: Ids.UnitId,
      id: Ids.DomainClaimId,
    ) {
      const { organisationId } = yield* readDb.read(fetchUnit(unit));
      yield* authorizer.run(
        principal,
        "org.setDomainVerification",
        { org: organisationId },
        Effect.fn("Domains.verifyCommit")(function* ({ actor, targets }) {
          const claim = yield* fetchClaim({ units: [unit], id });
          const { hostname } = claim;
          if (claim.orgId !== targets.org) return yield* NotFound.make({ resource: id });
          if (claim.kind === "direct") {
            return yield* invalid(
              hostname,
              "A TCP or UDP port's domain rests on its Cloudflare integration: there is nothing to verify.",
            );
          }
          if (claim.acmeState === "active") return { result: undefined };
          const { foreign } = yield* DomainProof.factsOf(claim);
          if (foreign !== null) {
            return yield* taken(
              `${foreign} ${hostname} cannot be handed to this organisation without proof.`,
            );
          }
          const blocker = yield* DomainProof.blockerOf(claim);
          if (blocker !== null) {
            return yield* taken(
              blocker === "taken"
                ? `${hostname} overlaps a name another project holds.`
                : `The gateway is still letting go of ${hostname}'s previous route. Try again in a moment.`,
            );
          }
          const now = yield* Clock.currentTimeMillis;
          const pointing =
            claim.lastCheck?.checks.some(
              ({ check, status }) => check === "address" && status === "ok",
            ) === true;
          const proof = { method: "manual", zone: null } as const;
          const by = actorKey(actor);
          const dropped = yield* DomainProof.activate(claim, proof, { by, pointing, now });
          const audited = yield* DomainProof.file(
            actor,
            Access.unitScope(unit),
            "domain.verified.manually",
            { domainId: id, hostname },
            now,
          );
          const served = yield* fetchClaim({ id });
          return {
            result: undefined,
            events: [domainChanged(served, now), ...dropped, audited],
            hotUpdates: [routeSignal.wake],
          };
        }),
      );
      return yield* readDb.read(Effect.provideContext(fetchDomain({ units: [unit], id }), reading));
    }),
    orgVerification: (principal: Principal, org: Ids.OrgId) =>
      authorizer.read(principal, (viewer) =>
        Effect.andThen(
          viewer.require("network.read", { scope: Access.orgScope(org) }),
          Effect.provideContext(verificationSettingsOf(org), reading),
        ),
      ),
    /** Replaces the domains approved for an organisation. What they verified stays verified. */
    setOrgVerification: (
      principal: Principal,
      org: Ids.OrgId,
      input: Gateway.OrgDomainVerificationUpdate,
    ) =>
      authorizer.run(
        principal,
        "org.setDomainVerification",
        { org },
        Effect.fn("Domains.setOrgVerification")(function* ({ actor, targets }) {
          const sql = yield* WriteSql;
          const target = targets.org;
          const before = yield* DomainProof.approvalOf(target);
          if (before.revision !== input.revision) {
            return yield* Conflict.make({
              code: "stale_revision",
              detail: `The organisation's approved domains changed (revision ${before.revision}). Reload and retry.`,
            });
          }
          const checked = yield* Effect.forEach(input.approvedDomains, approvable, {
            concurrency: 1,
          });
          const hostnames = Arr.sort(Arr.dedupe(checked), Order.String);
          if (hostnames.length > ApprovedDomains.MAX_ENTRIES) {
            return yield* invalid(
              "Approved domains",
              `Approve at most ${ApprovedDomains.MAX_ENTRIES} domains.`,
            );
          }
          const now = yield* Clock.currentTimeMillis;
          const json = yield* Effect.orDie(encodeHostnames(hostnames));
          yield* sql`
            INSERT INTO domain_approval (organisation_id, hostnames_json, updated_at)
            VALUES (${target}, ${json}, ${now})
            ON CONFLICT (organisation_id) DO UPDATE SET hostnames_json = excluded.hostnames_json,
              revision = revision + 1, updated_at = excluded.updated_at
          `;
          const audited = yield* DomainProof.file(
            actor,
            Access.orgScope(target),
            "domain.approved.changed",
            {
              approvedDomains: Arr.join(hostnames, ", "),
              previousApprovedDomains: Arr.join(before.hostnames, ", "),
            },
            now,
          );
          return {
            result: yield* Effect.provideContext(verificationSettingsOf(target), reading),
            events: [audited],
            hotUpdates: yield* recheck(target),
          };
        }),
      ),
    /** Forgets that an organisation proved a zone. What it verified stays verified. */
    revokeZone: (principal: Principal, org: Ids.OrgId, zone: string) =>
      authorizer.run(
        principal,
        "org.setDomainVerification",
        { org },
        Effect.fn("Domains.revokeZone")(function* ({ actor, targets }) {
          const sql = yield* WriteSql;
          const now = yield* Clock.currentTimeMillis;
          yield* sql`
            DELETE FROM domain_zone WHERE zone = ${zone} AND organisation_id = ${targets.org}
            RETURNING zone AS id
          `.pipe(Rows.orNotFound(zone));
          const scope = Access.orgScope(targets.org);
          return {
            result: undefined,
            events: [yield* DomainProof.file(actor, scope, "domain.zone.revoked", { zone }, now)],
          };
        }),
      ),
    settings: (principal: Principal) =>
      authorizer.read(principal, (viewer) =>
        Effect.andThen(viewer.require("system.read", {}), DomainSettings.read),
      ),
    updateSettings: (principal: Principal, input: Gateway.DomainSettingsUpdate) =>
      authorizer.run(
        principal,
        "node.settings.update",
        {},
        Effect.fn("Domains.updateSettings")(function* ({ actor }) {
          const now = yield* Clock.currentTimeMillis;
          const { before, after } = yield* DomainSettings.write(input, now);
          const audited = yield* DomainProof.file(
            actor,
            "node",
            "domain.settings.changed",
            {
              dnsResolvers: Arr.join(after.dnsResolvers, ", "),
              previousDnsResolvers: Arr.join(before.dnsResolvers, ", "),
            },
            now,
          );
          return { result: after, events: [audited], hotUpdates: yield* recheck(null) };
        }),
      ),
  };
});
