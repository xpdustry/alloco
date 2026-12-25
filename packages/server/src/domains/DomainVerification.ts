import { Ids, Gateway, Access } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { Authorizer } from "#access/Authorizer.ts";
import { type Principal, actorKey } from "#access/PrincipalLoader.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { NotFound, Conflict } from "#store/StoreErrors.ts";

import { blockerOf, activateRow, pointedLast } from "./ClaimActivation.ts";
import { verificationOf } from "./DnsRecords.ts";
import * as DomainProof from "./DomainProof.ts";
import type { DomainReads } from "./DomainReads.ts";
import { selectRows, invalid, domainChanged, waitingClaims } from "./DomainRows.ts";
import type { Domains } from "./DomainService.ts";
import * as DomainSettings from "./DomainSettings.ts";
import { RouteSignal } from "./RouteSignal.ts";

const MANUAL: DomainProof.Proof = { method: "manual", zone: null };

type Shape = Domains["Service"];

interface DomainVerificationDependencies {
  readonly toHttp: DomainReads["toHttp"];
  readonly fetchHttp: DomainReads["fetchHttp"];
  readonly zoneTokenOf: DomainReads["zoneTokenOf"];
  readonly checkSoon: (id: Ids.DomainClaimId) => Effect.Effect<void>;
}

export const makeDomainVerification = Effect.fnUntraced(function* ({
  toHttp,
  fetchHttp,
  zoneTokenOf,
  checkSoon,
}: DomainVerificationDependencies) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;

  const verify: Shape["verify"] = Effect.fn("Domains.verify")(function* (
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

  const orgVerification: Shape["orgVerification"] = (principal, org) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("network.read", { scope: Access.orgScope(org) }),
        orgVerificationOf(org),
      ),
    );

  const setOrgVerification: Shape["setOrgVerification"] = (principal, org, input) =>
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

  const revokeZone: Shape["revokeZone"] = (principal, org, zone) =>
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

  const settings: Shape["settings"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.require("system.read", {}), DomainSettings.read),
    );

  const updateSettings: Shape["updateSettings"] = (principal, input) =>
    authorizer.run(
      principal,
      "node.settings.update",
      {},
      Effect.fn("Domains.updateSettings")(function* (proof) {
        const now = yield* Clock.currentTimeMillis;
        const { before, after } = yield* DomainSettings.write(input, now);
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

  return { verify, orgVerification, setOrgVerification, revokeZone, settings, updateSettings };
});
