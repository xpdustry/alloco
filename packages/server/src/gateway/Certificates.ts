/**
 * In-memory TLS certificate observer for routed hostnames. Polls loopback TLS handshakes (falling
 * back to Caddy's issuance log on failure) every minute until active, then hourly to detect expiry
 * or failed renewals. A hostname whose certificate failed raises `certificate_failed` on its
 * server (the panel's on the node), resolved once one is served again or the name is no longer
 * routed.
 */
import { Access, Ids, type Runtime } from "@alloco/contract";
import { DnsWarnings } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Background from "#fibers/Background.ts";
import * as Loops from "#fibers/Loops.ts";
import * as Alerts from "#ops/Alerts.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import { Caddy, type CertificateSeen } from "./Caddy.ts";
import { CaddySync } from "./CaddySync.ts";

export interface Observed {
  readonly seen: CertificateSeen;
  readonly checkedAt: number;
}

interface Shape {
  /** Returns the latest observed certificate state for `hostname`, or `undefined` if not yet probed. */
  readonly of: (hostname: string) => Effect.Effect<Observed | undefined>;
  /** Probes every currently routed hostname immediately. */
  readonly checkNow: Effect.Effect<void>;
}

export class GatewayCertificates extends Context.Service<GatewayCertificates, Shape>()(
  "alloco/gateway/GatewayCertificates",
) {}

const LOOK_EVERY = Duration.minutes(1);
const ACTIVE_EVERY = Duration.hours(1);
const CONCURRENCY = 8;
const WILDCARD_PROBE = "alloco-dns-check";

/** Substitutes a concrete probe subdomain for wildcard certificates because TLS SNI requires a concrete hostname. */
const serverNameOf = (hostname: string) =>
  hostname.startsWith("*.") ? `${WILDCARD_PROBE}.${hostname.slice(2)}` : hostname;

export interface Options {
  /** Certificate probe interval; `null` disables the background loop. */
  readonly lookEvery?: Duration.Duration | null;
}

const SubjectRow = Schema.Struct({ subject: Schema.String });
const UnitRow = Schema.Struct({ unit_id: Ids.UnitId, waiting: Schema.Literals([0, 1]) });

const subjectOf = (hostname: string) => `domain:${hostname}`;

/**
 * Where a hostname's alert is filed: the server its domain routes to, else the node's panel.
 * `null` while its DNS does not point here yet: a certificate cannot be issued before then, but
 * for one proven through a DNS integration.
 */
const scopeOf = (hostname: string) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT p.unit_id,
        d.dns_integration_id IS NULL AND d.dns_lost_detail IS ${DnsWarnings.NOT_POINTING}
          AS waiting
      FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
      WHERE d.hostname = ${hostname} AND d.kind = 'http' AND d.acme_state = 'active'
      ORDER BY d.id LIMIT 1
    `.pipe(
      Rows.all(UnitRow),
      Effect.map(([row]): Runtime.Place | null =>
        row === undefined ? "node" : row.waiting === 1 ? null : Access.unitScope(row.unit_id),
      ),
    ),
  );

/** Raises `certificate_failed` for the names that failed, and resolves it for those that healed. */
const settleAlerts = Effect.fn("GatewayCertificates.settleAlerts")(function* (
  failed: ReadonlyArray<readonly [string, string]>,
  healed: ReadonlyArray<string>,
  at: number,
) {
  const raised = yield* Effect.forEach(
    failed,
    ([hostname, reason]) =>
      Effect.flatMap(scopeOf(hostname), (scope) =>
        scope === null
          ? Effect.succeed([])
          : Alerts.raise({
              kind: "certificate_failed",
              severity: "critical",
              scope,
              subject: subjectOf(hostname),
              summary: `The certificate for ${hostname} could not be issued or renewed: ${reason}`,
              detail: { hostname, reason },
              at,
            }).pipe(Effect.map((event) => [event])),
      ),
    { concurrency: 1 },
  );
  const resolved = yield* Effect.forEach(
    healed,
    (hostname) => Alerts.resolve("certificate_failed", subjectOf(hostname), at),
    { concurrency: 1 },
  );
  return { result: undefined, events: [...raised.flat(), ...resolved.flat()] };
});

const make = Effect.fn("GatewayCertificates.make")(function* (options: Options) {
  const caddy = yield* Caddy;
  const caddySync = yield* CaddySync;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const observed = yield* Ref.make<ReadonlyMap<string, Observed>>(new Map());

  const openAlerts = readDb.read(
    SqlClient.SqlClient.use((sql) =>
      sql`
        SELECT subject FROM alert WHERE kind = 'certificate_failed' AND resolved_at IS NULL
      `.pipe(Rows.all(SubjectRow)),
    ),
  );

  /**
   * Brings the alerts up to date with what was just looked at: raised after two failed looks in a
   * row, not on every look; healed only once Caddy's routes are known, as a boot starts without.
   */
  const alert = Effect.fn("GatewayCertificates.alert")(function* (
    looked: ReadonlyArray<readonly [string, Observed]>,
    known: ReadonlyMap<string, Observed>,
    routed: ReadonlyArray<string>,
    rendered: boolean,
  ) {
    const rows = yield* openAlerts;
    const open = new Set(Arr.map(rows, (row) => row.subject));
    const failed = Arr.flatMap(looked, ([hostname, { seen }]) =>
      seen.state === "failed" &&
      known.get(hostname)?.seen.state === "failed" &&
      !open.has(subjectOf(hostname))
        ? [[hostname, seen.reason] as const]
        : [],
    );
    const active = new Set(
      Arr.flatMap(looked, ([hostname, { seen }]) => (seen.state === "active" ? [hostname] : [])),
    );
    const served = new Set(routed);
    const healed = Arr.flatMap([...open], (subject) => {
      const hostname = subject.slice("domain:".length);
      return active.has(hostname) || (rendered && !served.has(hostname)) ? [hostname] : [];
    });
    if (failed.length === 0 && healed.length === 0) return;
    const at = yield* Clock.currentTimeMillis;
    yield* commits.commit(settleAlerts(failed, healed, at));
  });

  const look = Effect.fn("GatewayCertificates.look")(function* (hostname: string) {
    const seen = yield* caddy.certificate(hostname, serverNameOf(hostname));
    const checkedAt = yield* Clock.currentTimeMillis;
    return [hostname, { seen, checkedAt }] as const;
  });

  const sweep = Effect.fn("GatewayCertificates.sweep")(function* (
    due: (previous: Observed | undefined, now: number) => boolean,
  ) {
    // Read before the names: a first render that lands in between makes them known only next time.
    const rendered = (yield* caddySync.status).desiredHash !== null;
    const routed = yield* caddySync.served;
    const now = yield* Clock.currentTimeMillis;
    const known = yield* Ref.get(observed);
    const looked = yield* Effect.forEach(
      Arr.filter(routed, (hostname) => due(known.get(hostname), now)),
      look,
      { concurrency: CONCURRENCY },
    );
    yield* alert(looked, known, routed, rendered).pipe(
      Effect.catchCause((cause) => Effect.logWarning("certificate alerts not updated", cause)),
    );
    yield* Ref.update(observed, (current) => {
      const next = new Map(looked);
      for (const hostname of routed) {
        const kept = current.get(hostname);
        if (!next.has(hostname) && kept !== undefined) next.set(hostname, kept);
      }
      return next;
    });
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
      Effect.andThen(Effect.sleep(every)),
      Loops.forever,
      Background.forkScoped,
    );
  }

  return GatewayCertificates.of({
    of: (hostname) => Effect.map(Ref.get(observed), (all) => all.get(hostname)),
    checkNow,
  });
});

export const layer = (options: Options = {}) => Layer.effect(GatewayCertificates, make(options));
