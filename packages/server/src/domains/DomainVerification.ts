import { Ids, Gateway, Access } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { SESSION_TTL_MS } from "#access/Authenticator.ts";
import { Authorizer } from "#access/Authorizer.ts";
import { type Principal, actorKey } from "#access/PrincipalLoader.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { blockerOf, activateRow, pointedLast } from "./ClaimActivation.ts";
import { requireDnsIntegration } from "./ClaimRules.ts";
import { verificationOf } from "./DnsRecords.ts";
import type { DomainChecks } from "./DomainChecks.ts";
import * as DomainProof from "./DomainProof.ts";
import {
  selectRows,
  invalid,
  domainChanged,
  waitingClaims,
  waitingClaimsGone,
} from "./DomainRows.ts";
import * as GatewaySettings from "./GatewaySettings.ts";
import * as Hostnames from "./Hostnames.ts";
import { RouteSignal } from "./RouteSignal.ts";

const MANUAL: DomainProof.Proof = { method: "manual", zone: null };

const OwnerRow = Schema.Struct({ organisation_id: Ids.OrgId });

/** Requires `id` to be some organisation's Cloudflare integration whose zone holds the panel's `hostname`. */
const requirePanelIntegration = Effect.fn("Domains.requirePanelIntegration")(function* (
  id: Ids.IntegrationId,
  hostname: string,
) {
  const sql = yield* ReadSql;
  const owner = yield* sql`SELECT organisation_id FROM integration WHERE id = ${id}`.pipe(
    Rows.oneOption(OwnerRow),
  );
  if (owner._tag === "None") return yield* invalid(hostname, "No integration has this ID.");
  yield* requireDnsIntegration(owner.value.organisation_id, id, hostname);
});

const PanelOverlapRow = Schema.Struct({
  id: Ids.DomainClaimId,
  unit_id: Ids.UnitId,
  held: Schema.Literals([0, 1]),
});

/** Validates a panel hostname, rejecting overlaps that hold their hostname and deleting the claims that only wait. */
const panelHostnameOf = Effect.fn("Domains.panelHostnameOf")(function* (input: string) {
  const sql = yield* WriteSql;
  const checked = Hostnames.check(input);
  if ("problem" in checked) return yield* invalid(input, checked.problem);
  if (checked.wildcard) return yield* invalid(input, "The panel needs one exact hostname.");
  const { hostname } = checked;
  const parent = Str.slice(hostname.indexOf(".") + 1)(hostname);
  const claimed = yield* sql`
    SELECT d.id, p.unit_id, (d.verified_at IS NOT NULL OR d.held_at IS NOT NULL) AS held
    FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
    WHERE d.hostname IN (${hostname}, ${`*.${parent}`})
  `.pipe(Rows.all(PanelOverlapRow));
  if (Arr.some(claimed, (row) => row.held === 1)) {
    return yield* Conflict.make({
      code: "hostname_taken",
      detail: `A domain on this node already holds ${hostname}.`,
    });
  }
  if (claimed.length > 0) {
    yield* sql`DELETE FROM domain_claim WHERE ${sql.in(
      "id",
      Arr.map(claimed, (row) => row.id),
    )}`;
  }
  return { hostname, dropped: claimed };
});

/**
 * The addresses to keep from being claimed once the panel answers at `hostname`: whoever serves one
 * receives the session cookie of each browser that signed in there and still opens it.
 */
const formerPanelsOf = (
  { panelHostname, formerPanels }: GatewaySettings.Settings,
  hostname: string | null,
  now: number,
) => [
  ...formerPanels.filter((former) => former.until > now && former.hostname !== hostname),
  ...(panelHostname === null || panelHostname === hostname
    ? []
    : [{ hostname: panelHostname, until: now + SESSION_TTL_MS }]),
];

interface DomainVerificationDependencies {
  readonly checks: DomainChecks;
  readonly checkSoon: (id: Ids.DomainClaimId) => Effect.Effect<void>;
}

export const makeDomainVerification = Effect.fnUntraced(function* ({
  checks: { toHttp, fetchHttp, zoneTokenOf },
  checkSoon,
}: DomainVerificationDependencies) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;

  const stored = yield* Effect.orDie(readDb.read(GatewaySettings.read));
  const panel = yield* Ref.make(stored.settings.panelHostname);

  /**
   * Needs `node: full`. Reserves the panel hostname, with the DNS integration and origin lock asked
   * (omitted ones are kept, all cleared with the hostname); fails with `Conflict` if a claim that
   * holds its hostname overlaps it.
   */
  const setPanelHostname = (principal: Principal, input: Gateway.PanelHostname) =>
    authorizer.run(
      principal,
      "node.settings.update",
      {},
      Effect.fn("Domains.setPanelHostname")(function* () {
        const reserved = input.hostname === null ? null : yield* panelHostnameOf(input.hostname);
        const hostname = reserved?.hostname ?? null;
        const { settings } = yield* GatewaySettings.read;
        const asked =
          input.dnsIntegrationId === undefined
            ? settings.panelDnsIntegrationId
            : input.dnsIntegrationId;
        const integration = hostname === null ? null : asked;
        if (hostname !== null && integration !== null) {
          yield* requirePanelIntegration(integration, hostname);
        }
        const now = yield* Clock.currentTimeMillis;
        const revision = yield* GatewaySettings.write(
          {
            ...settings,
            panelHostname: hostname,
            formerPanels: formerPanelsOf(settings, hostname, now),
            panelDnsIntegrationId: integration,
            panelOriginLock: hostname !== null && (input.originLock ?? settings.panelOriginLock),
          },
          now,
        );
        return {
          result: revision,
          events: waitingClaimsGone(reserved?.dropped ?? [], now),
          hotUpdates: [Ref.set(panel, hostname), routeSignal.wake],
        };
      }),
    );

  /**
   * Needs `node: full`. Verifies one waiting `http` claim without proof and serves it at once,
   * whatever its DNS says, recording who did. Fails with `Conflict` when another project holds an
   * overlapping name or another organisation has proven the hostname's zone.
   */
  const verify = Effect.fn("Domains.verify")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    id: Ids.DomainClaimId,
  ) {
    const located = yield* readDb.read(fetchUnit(unit));
    return yield* authorizer.run(
      principal,
      "org.setDomainVerification",
      { org: located.organisationId },
      Effect.fn("Domains.verifyCommit")(function* (proof) {
        const [row] = yield* selectRows({ unit, id });
        if (row === undefined || (yield* fetchUnit(unit)).organisationId !== proof.targets.org) {
          return yield* NotFound.make({ resource: id });
        }
        if (row.kind === "direct") {
          return yield* invalid(
            row.hostname,
            "A TCP or UDP port's domain rests on its Cloudflare integration: there is nothing to verify.",
          );
        }
        if (row.acme_state === "active") return { result: yield* toHttp(row) };
        const now = yield* Clock.currentTimeMillis;
        const facts = yield* DomainProof.factsOf(
          row.organisation_id,
          row.hostname,
          row.dns_integration_id,
          now,
        );
        // A proven zone is its organisation's; what an integration holds, a node admin may overrule.
        const proven = facts.foreign?.by === "zone" ? facts.foreign.detail : null;
        const blocker = proven === null ? yield* blockerOf(row) : null;
        if (proven !== null || blocker === "taken") {
          return yield* Conflict.make({
            code: "hostname_taken",
            detail:
              proven === null
                ? `${row.hostname} overlaps a name another project holds.`
                : `${proven} ${row.hostname} cannot be handed to this organisation without proof.`,
          });
        }
        if (blocker !== null) {
          return yield* Conflict.make({
            code: "hostname_taken",
            detail: `The gateway is still letting go of ${row.hostname}'s previous route. Try again in a moment.`,
          });
        }
        const by = actorKey(proof.actor);
        const dropped = (yield* activateRow(row, MANUAL, by, null, pointedLast(row), now)) ?? [];
        const audited = yield* DomainProof.appendHistory({
          actor: by,
          verb: "domain.verified.manually",
          detail: {
            domainId: row.id,
            hostname: row.hostname,
            ...(facts.foreign === null ? {} : { despite: facts.foreign.detail }),
          },
          at: now,
          place: { kind: "unit", unit: row.unit_id },
        });
        const domain = yield* fetchHttp({ unit, id });
        return {
          result: domain,
          events: [domainChanged(domain, now), ...dropped, audited],
          hotUpdates: [routeSignal.wake],
        };
      }),
    );
  });

  const orgVerificationOf = Effect.fn("Domains.orgVerificationOf")(function* (org: Ids.OrgId) {
    const approval = yield* DomainProof.approvalOf(org);
    const zoneToken = yield* zoneTokenOf(org);
    const verification: Gateway.OrgDomainVerification = {
      organisationId: org,
      approvedDomains: approval.hostnames,
      zoneRecordValue: verificationOf("", zoneToken).value,
      zones: yield* DomainProof.zonesOf(org),
      revision: approval.revision,
      updatedAt: approval.updatedAt === null ? null : DateTime.makeUnsafe(approval.updatedAt),
    };
    return verification;
  });

  const orgVerification = (principal: Principal, org: Ids.OrgId) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("network.read", { scope: Access.orgScope(org) }),
        orgVerificationOf(org),
      ),
    );

  /**
   * Needs `node: full`. Replaces the organisation's approved domains, recording who did. Claims
   * already verified stay so whatever was removed.
   */
  const setOrgVerification = (
    principal: Principal,
    org: Ids.OrgId,
    input: Gateway.OrgDomainVerificationUpdate,
  ) =>
    authorizer.run(
      principal,
      "org.setDomainVerification",
      { org },
      Effect.fn("Domains.setOrgVerification")(function* (proof) {
        const target = proof.targets.org;
        const now = yield* Clock.currentTimeMillis;
        const { before, after } = yield* DomainProof.writeApproval(target, input, now);
        const audited = yield* DomainProof.appendHistory({
          actor: actorKey(proof.actor),
          verb: "domain.approved.changed",
          detail: {
            approvedDomains: Arr.join(after.hostnames, ", "),
            previousApprovedDomains: Arr.join(before.hostnames, ", "),
          },
          at: now,
          place: { kind: "org", org: target },
        });
        const waiting = yield* waitingClaims(target);
        return {
          result: yield* orgVerificationOf(target),
          events: [audited],
          hotUpdates: Arr.map(waiting, (claim) => checkSoon(claim.id)),
        };
      }),
    );

  /**
   * Needs `node: full`. Forgets a zone the organisation proved; claims already verified through
   * it stay.
   */
  const revokeZone = (principal: Principal, org: Ids.OrgId, zone: string) =>
    authorizer.run(
      principal,
      "org.setDomainVerification",
      { org },
      Effect.fn("Domains.revokeZone")(function* (proof) {
        const target = proof.targets.org;
        if (!(yield* DomainProof.revokeZone(target, zone))) {
          return yield* NotFound.make({ resource: zone });
        }
        const now = yield* Clock.currentTimeMillis;
        const audited = yield* DomainProof.appendHistory({
          actor: actorKey(proof.actor),
          verb: "domain.zone.revoked",
          detail: { zone },
          at: now,
          place: { kind: "org", org: target },
        });
        return { result: undefined, events: [audited] };
      }),
    );

  const settings = (principal: Principal) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.require("system.read", {}), GatewaySettings.readDomains),
    );

  /** Needs `node: full`. */
  const updateSettings = (principal: Principal, input: Gateway.DomainSettingsUpdate) =>
    authorizer.run(
      principal,
      "node.settings.update",
      {},
      Effect.fn("Domains.updateSettings")(function* (proof) {
        const now = yield* Clock.currentTimeMillis;
        const { before, after } = yield* GatewaySettings.writeDomains(input, now);
        const audited = yield* DomainProof.appendHistory({
          actor: actorKey(proof.actor),
          verb: "domain.settings.changed",
          detail: {
            dnsResolvers: Arr.join(after.dnsResolvers, ", "),
            previousDnsResolvers: Arr.join(before.dnsResolvers, ", "),
          },
          at: now,
          place: { kind: "node" },
        });
        const waiting = yield* waitingClaims();
        return {
          result: after,
          events: [audited],
          hotUpdates: Arr.map(waiting, (claim) => checkSoon(claim.id)),
        };
      }),
    );

  return {
    setPanelHostname,
    panelHostname: Ref.get(panel),
    verify,
    orgVerification,
    setOrgVerification,
    revokeZone,
    settings,
    updateSettings,
  };
});
