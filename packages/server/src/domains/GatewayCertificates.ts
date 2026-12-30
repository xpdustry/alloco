/**
 * Watches the certificate Caddy serves for each routed hostname, every minute until there is a
 * valid one and then every hour, and raises `certificate_failed` when it keeps failing to get one.
 */
import { Access, DnsWarnings, type Events, Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as Alerts from "#ops/Alerts.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import { Caddy, type CertificateSeen } from "./Caddy.ts";
import { CaddySync } from "./CaddySync.ts";

interface Observed {
  /** `null` for the panel's own name. */
  readonly claim: Ids.DomainClaimId | null;
  readonly seen: CertificateSeen;
  readonly checkedAt: number;
  /** Since when every look failed; `null` while the last one did not, or DNS is still missing. */
  readonly failingSince: number | null;
}

const LOOK_EVERY = Duration.minutes(1);
const ACTIVE_EVERY = Duration.hours(1);
/**
 * Caddy's first tries often fail on a new domain, as each one may use another ACME challenge. It
 * retries about 1, 3, 5 and 10 minutes after the first failure: this leaves room for two retries.
 */
const RAISE_AFTER = Duration.minutes(4);
const CONCURRENCY = 8;
const WILDCARD_PROBE = "alloco-dns-check";

/** Substitutes a concrete probe subdomain for wildcard certificates because TLS SNI requires a concrete hostname. */
const serverNameOf = (hostname: string) =>
  hostname.startsWith("*.") ? `${WILDCARD_PROBE}.${hostname.slice(2)}` : hostname;

export interface Options {
  /** Certificate probe interval; `null` disables the background loop. */
  readonly lookEvery?: Duration.Duration | null;
}

const OpenRow = Schema.Struct({
  subject: Schema.String,
  claim: Schema.NullOr(Schema.String),
});
const ClaimRow = Schema.Struct({
  id: Ids.DomainClaimId,
  hostname: Schema.String,
  unit: Ids.UnitId,
  waiting: Schema.BooleanFromBit,
});
type Claim = typeof ClaimRow.Type;

const subjectOf = (hostname: string) => `domain:${hostname}`;

/** One is `waiting` without a DNS integration: no certificate comes before the name points here. */
const activeClaims = ReadSql.use((sql) =>
  sql`
    SELECT d.id, d.hostname, p.unit_id AS unit,
      d.dns_integration_id IS NULL AND d.dns_lost_detail IS ${DnsWarnings.NOT_POINTING} AS waiting
    FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
    WHERE d.kind = 'http' AND d.acme_state = 'active'
  `.pipe(Rows.all(ClaimRow)),
);

const make = Effect.fn("GatewayCertificates.make")(function* (options: Options) {
  const caddy = yield* Caddy;
  const caddySync = yield* CaddySync;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const observed = yield* Ref.make<ReadonlyMap<string, Observed>>(new Map());

  const openAlerts = readDb.read(
    ReadSql.use((sql) =>
      sql`
        SELECT subject, detail_json ->> '$.claim' AS claim FROM alert
        WHERE kind = 'certificate_failed' AND resolved_at IS NULL
      `.pipe(Rows.all(OpenRow)),
    ),
  );

  /** Raises once a name kept failing for `RAISE_AFTER`. Resolves once served, unrouted or claimed again. */
  const alert = Effect.fn("GatewayCertificates.alert")(function* (
    looked: ReadonlyMap<string, Observed>,
    claims: ReadonlyMap<string, Claim>,
    gone: (hostname: string) => boolean,
  ) {
    const rows = yield* openAlerts;
    const open = Arr.map(rows, ({ subject, claim }) => ({
      hostname: subject.slice(subjectOf("").length),
      claim,
    }));
    const healed = Arr.filter(
      open,
      ({ hostname, claim }) =>
        looked.get(hostname)?.seen.state === "active" ||
        claim !== (claims.get(hostname)?.id ?? null) ||
        gone(hostname),
    );
    const failed = Arr.flatMap(
      [...looked],
      ([hostname, { claim, seen, checkedAt, failingSince }]) =>
        seen.state === "failed" &&
        failingSince !== null &&
        checkedAt - failingSince >= Duration.toMillis(RAISE_AFTER) &&
        !open.some((one) => one.hostname === hostname)
          ? [{ hostname, claim, reason: seen.reason }]
          : [],
    );
    if (failed.length === 0 && healed.length === 0) return;
    const at = yield* Clock.currentTimeMillis;
    yield* commits.commit(
      Effect.gen(function* () {
        const events: Array<Events.EventDraft> = [];
        const active = yield* activeClaims;
        const current = new Map(Arr.map(active, (row) => [row.hostname, row] as const));
        for (const { hostname, claim, reason } of failed) {
          const row = current.get(hostname);
          // The name may have been released, or claimed again, while its certificate was looked at.
          if ((row?.id ?? null) !== claim || row?.waiting === true) continue;
          const raised = yield* Alerts.raise({
            kind: "certificate_failed",
            severity: "critical",
            scope: row === undefined ? "node" : Access.unitScope(row.unit),
            subject: subjectOf(hostname),
            summary: `Could not get a certificate for ${hostname}. Alloco keeps trying, but check its DNS settings.`,
            detail: { hostname, reason, claim },
            at,
          });
          events.push(raised);
        }
        for (const { hostname } of healed) {
          const resolved = yield* Alerts.resolve("certificate_failed", subjectOf(hostname), at);
          events.push(...resolved);
        }
        return { result: undefined, events };
      }),
    );
  });

  const look = Effect.fn("GatewayCertificates.look")(function* (
    hostname: string,
    previous: Observed | undefined,
    row: Claim | undefined,
  ) {
    const seen = yield* caddy.certificate(hostname, serverNameOf(hostname));
    const checkedAt = yield* Clock.currentTimeMillis;
    const claim = row?.id ?? null;
    const since = previous?.claim === claim ? previous.failingSince : null;
    const failingSince =
      seen.state === "failed" && row?.waiting !== true ? (since ?? checkedAt) : null;
    return [hostname, { claim, seen, checkedAt, failingSince }] as const;
  });

  const sweep = Effect.fn("GatewayCertificates.sweep")(function* (
    due: (previous: Observed | undefined, now: number) => boolean,
  ) {
    // Read before the names: a first render that lands in between makes them known only next time.
    const rendered = (yield* caddySync.status).desiredHash !== null;
    const routed = yield* caddySync.served;
    const now = yield* Clock.currentTimeMillis;
    const known = yield* Ref.get(observed);
    const rows = yield* readDb.read(activeClaims);
    const claims = new Map(Arr.map(rows, (row) => [row.hostname, row] as const));
    const looked = yield* Effect.forEach(
      Arr.filter(routed, (hostname) => due(known.get(hostname), now)),
      (hostname) => look(hostname, known.get(hostname), claims.get(hostname)),
      { concurrency: CONCURRENCY },
    );
    const seen = new Map(looked);
    // A boot starts without Caddy's routes: until they are known, no name is gone.
    const gone = (hostname: string) => rendered && !routed.includes(hostname);
    yield* alert(seen, claims, gone).pipe(
      Effect.catchCause((cause) => Effect.logWarning("certificate alerts not updated", cause)),
    );
    yield* Ref.update(
      observed,
      (current) =>
        new Map(Arr.filter([...current, ...seen], ([hostname]) => routed.includes(hostname))),
    );
  });

  const checkNow = sweep(() => true);

  const due = (previous: Observed | undefined, now: number) =>
    previous === undefined ||
    previous.seen.state !== "active" ||
    now - previous.checkedAt >= Duration.toMillis(ACTIVE_EVERY);

  if (options.lookEvery !== null) {
    const every = options.lookEvery ?? LOOK_EVERY;
    // This loop outlives the span the layer is built under: each sweep starts its own trace.
    yield* sweep(due).pipe(
      Effect.withSpan("GatewayCertificates.scheduledSweep", { root: true }),
      Effect.catchCause((cause) => Effect.logWarning("certificate sweep failed", cause)),
      Effect.andThen(Effect.sleep(every)),
      Loops.forever,
      Background.forkScoped,
    );
  }

  return {
    /** The certificate last seen for `hostname`, once it was looked at. */
    of: (hostname: string) => Effect.map(Ref.get(observed), (all) => all.get(hostname)),
    /** Looks at every routed hostname now. */
    checkNow,
  };
});

export class GatewayCertificates extends Context.Service<GatewayCertificates>()(
  "alloco/domains/GatewayCertificates",
  { make },
) {}

export const layer = (options: Options = {}) => Layer.effect(GatewayCertificates, make(options));
