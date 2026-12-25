import { Gateway } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { Secrets } from "#store/Secrets.ts";

import { type Evidence, NO_EVIDENCE, type Checked, type Findings } from "./ClaimActivation.ts";
import { probeName } from "./ClaimRules.ts";
import { CloudflareDns } from "./CloudflareDns.ts";
import { type Session, type TxtAnswer, type AddressAnswer, DnsCheck } from "./DnsCheck.ts";
import { verificationOf } from "./DnsRecords.ts";
import * as Diagnostics from "./DomainDiagnostics.ts";
import * as DomainProof from "./DomainProof.ts";
import type { DomainReads } from "./DomainReads.ts";
import { type HttpRow } from "./DomainRows.ts";
import { NodeIdentity } from "./NodeIdentity.ts";

/** Bounds one domain check, so `retry` answers in time whatever DNS and Cloudflare do. */
const CHECK_TIMEOUT = Duration.seconds(20);

/** Bounds one lookup of a check: a slow one fails alone, and what the others found stands. */
const LOOKUP_TIMEOUT = Duration.seconds(8);

/** Bounds a lookup whose answer the check can conclude without. */
const OPTIONAL_TIMEOUT = Duration.seconds(3);

const CLOUDFLARE_TIMEOUT = Duration.seconds(6);

/**
 * Runs `lookup` for at most `share`, and gives what `late` makes of the reason when it has not
 * answered by then.
 */
export type Within = <A>(
  lookup: Effect.Effect<A>,
  share: Duration.Duration,
  late: (reason: string) => A,
) => Effect.Effect<A>;

export const budget = Effect.map(Clock.currentTimeMillis, (began): Within => {
  const deadline = began + Duration.toMillis(CHECK_TIMEOUT);
  return (lookup, share, late) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      if (now >= deadline) {
        return Effect.succeed(
          late(`the check's ${Duration.format(CHECK_TIMEOUT)} ran out before this was asked`),
        );
      }
      const most = Duration.min(share, Duration.millis(deadline - now));
      return Effect.map(
        Effect.timeoutOption(lookup, most),
        Option.getOrElse(() => late(`no answer in ${Duration.format(most)}`)),
      );
    });
});

/** The status to keep of a zone Cloudflare was asked about; `null` when it gave no answer. */
export const statusSaid = (seen: Diagnostics.CloudflareSeen) => {
  if ("status" in seen) return seen.status;
  return seen.absent ? DomainProof.UNSEEN : null;
};

const TXT: DomainProof.Proof = { method: "txt", zone: null };

interface DomainEvidenceDependencies {
  readonly zoneTokenOf: DomainReads["zoneTokenOf"];
}

export const makeDomainEvidence = Effect.fnUntraced(function* ({
  zoneTokenOf,
}: DomainEvidenceDependencies) {
  const secrets = yield* Secrets;
  const cloudflareDns = yield* CloudflareDns;
  const identity = yield* NodeIdentity;
  const dns = yield* DnsCheck;

  const cloudflareSeen = (
    zone: Pick<DomainProof.CloudflareZone, "credential" | "zone">,
    within: Within,
  ) =>
    within<Diagnostics.CloudflareSeen>(
      secrets.decryptVersion(zone.credential).pipe(
        Effect.flatMap((token) => cloudflareDns.readZone(token, zone.zone)),
        Effect.match({
          onFailure: (error) =>
            error._tag === "CloudflareDnsError"
              ? { error: error.detail, absent: error.status === 404 }
              : { error: "the integration's token cannot be read", absent: false },
          onSuccess: ({ status }) => ({ status }),
        }),
      ),
      CLOUDFLARE_TIMEOUT,
      (error) => ({ error, absent: false }),
    );

  /** Asks Cloudflare whether one of the organisation's own integrations holds the hostname in an active zone. */
  const cloudflareProof = Effect.fn("Domains.cloudflareProof")(function* (
    zones: ReadonlyArray<DomainProof.CloudflareZone>,
    within: Within,
  ) {
    const checks: Array<Gateway.DomainCheck> = [];
    for (const zone of Arr.take(zones, 2)) {
      const seen = yield* cloudflareSeen(zone, within);
      const check = Diagnostics.cloudflareCheck(zone.zone, seen);
      checks.push(check);
      if (check.status === "ok") {
        const held: Evidence = {
          proof: { method: "cloudflare", zone: zone.zone },
          witnessed: null,
          checks,
          through: zone,
        };
        return held;
      }
    }
    const none: Evidence = { ...NO_EVIDENCE, checks };
    return none;
  });

  const txtWithin = (session: Session, within: Within, name: string, share: Duration.Duration) =>
    within<TxtAnswer>(session.txt(name), share, (error) => ({
      name,
      resolver: null,
      error,
      values: [],
    }));

  /**
   * Looks for the claim's own TXT record, and for the organisation's at the apex of the hostname's
   * zone. Either one at the apex shows the organisation to hold the zone. Once the claim's own
   * record proves it, the apex's is looked for only briefly: it can add the zone, never the proof.
   */
  const txtProof = Effect.fn("Domains.txtProof")(function* (
    row: HttpRow,
    zone: string | null,
    session: Session,
    within: Within,
  ) {
    const own = verificationOf(row.hostname, row.verification_token);
    const asked = yield* txtWithin(session, within, own.name, LOOKUP_TIMEOUT);
    const txt = Diagnostics.txtCheck("txt", asked, own.value);
    const proof = txt.status === "ok" ? TXT : null;
    if (zone === null) {
      const lone: Evidence = { ...NO_EVIDENCE, proof, checks: [txt] };
      return lone;
    }
    const zoneToken = yield* zoneTokenOf(row.organisation_id);
    const apex = verificationOf(zone, zoneToken);
    const atApex = apex.name === own.name;
    const zoneTxt = Diagnostics.txtCheck(
      "zone_txt",
      atApex
        ? asked
        : yield* txtWithin(
            session,
            within,
            apex.name,
            proof === null ? LOOKUP_TIMEOUT : OPTIONAL_TIMEOUT,
          ),
      apex.value,
    );
    const proven = zoneTxt.status === "ok";
    const found: Evidence = {
      proof: proof ?? (proven ? { method: "zone", zone } : null),
      witnessed: proven || (proof !== null && atApex) ? zone : null,
      checks: [txt, zoneTxt],
      through: null,
    };
    return found;
  });

  const evidenceOf = Effect.fn("Domains.evidenceOf")(function* (
    checked: Checked,
    session: Session,
    within: Within,
  ) {
    if (checked.proof !== null) {
      const standing: Evidence = { ...NO_EVIDENCE, proof: checked.proof };
      return standing;
    }
    const held = yield* cloudflareProof(checked.facts.cloudflare, within);
    if (held.proof !== null) return held;
    const published = yield* txtProof(checked.row, checked.facts.zone, session, within);
    const all: Evidence = { ...published, checks: [...held.checks, ...published.checks] };
    return all;
  });

  const findingsOf = (checked: Checked, answer: AddressAnswer, evidence: Evidence): Findings => ({
    ...evidence,
    answer,
    address: Diagnostics.addressCheck(answer, identity.addresses, checked.cloudflare),
  });

  /**
   * Asks DNS, and Cloudflare, what the claim needs known. A waiting claim's ownership is only sought
   * while unproven. Each question has its own time within the check's: one left unanswered is
   * recorded as such, and takes nothing from what the others found.
   */
  const inspect = Effect.fn("Domains.inspect")(function* (checked: Checked, within: Within) {
    const name = probeName(checked.row.hostname);
    const session = yield* dns.session(checked.settings.dnsResolvers);
    const answer = yield* within<AddressAnswer>(
      session.addresses(name, checked.cloudflare),
      LOOKUP_TIMEOUT,
      (error) => ({ name, resolver: null, error, records: [] }),
    );
    const evidence =
      checked.row.acme_state === "active"
        ? NO_EVIDENCE
        : yield* evidenceOf(checked, session, within);
    return findingsOf(checked, answer, evidence);
  });

  return { cloudflareSeen, inspect };
});

export type DomainEvidence = Effect.Success<ReturnType<typeof makeDomainEvidence>>;
