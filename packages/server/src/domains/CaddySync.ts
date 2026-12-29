import { Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { Caddy } from "./Caddy.ts";
import * as GatewayConfig from "./CaddyConfig.ts";
import { CloudflareIps } from "./CloudflareIps.ts";
import { CaddyError } from "./DomainErrors.ts";
import type { GatewayPorts } from "./GatewayPorts.ts";
import * as GatewaySettings from "./GatewaySettings.ts";
import { type GatewayStatus, NOTHING_SEEN, scrub } from "./GatewayStatus.ts";
import { RouteSignal } from "./RouteSignal.ts";

export interface CaddySyncOptions {
  readonly adminSocket: string;
  readonly panelPort: number;
  readonly gatewayPorts?: GatewayPorts | undefined;
  /** Shows a panel request came through our Caddy; 32 random bytes per boot unless given. */
  readonly proxyToken?: Redacted.Redacted<string>;
  readonly accessLog?: string;
  /** How often Cloudflare's ranges are fetched; `null` turns it off. */
  readonly cloudflareEvery?: Duration.Duration | null;
  /** How often a healthy gateway is checked when nothing changed; `null` turns it off. */
  readonly checkEvery?: Duration.Duration | null;
}

const RETRY_BASE = Duration.millis(200);
const RETRY_MAX = Duration.seconds(30);

const DomainRow = Schema.Struct({
  id: Ids.DomainClaimId,
  hostname: Schema.String,
  originLock: Schema.BooleanFromBit,
  unit: Schema.String,
  ip: Schema.String,
  port: Schema.Int,
  credential: Schema.NullOr(Ids.SecretVersionId),
  redirectTo: Schema.NullOr(Schema.String),
  redirectStatus: Schema.NullOr(Schema.Literals([301, 302, 307, 308])),
  redirectPreservePath: Schema.NullOr(Schema.BooleanFromBit),
});

const PathRow = Schema.Struct({
  claim: Ids.DomainClaimId,
  path: Schema.String,
  stripPrefix: Schema.BooleanFromBit,
  unit: Schema.String,
  ip: Schema.String,
  port: Schema.Int,
});

const CredentialRow = Schema.Struct({ credential: Schema.NullOr(Ids.SecretVersionId) });

const FenceRow = Schema.Struct({
  kind: Schema.Literals(["address", "hostname"]),
  revision: Schema.Int,
});

/** A path route is only read while its target belongs to the domain's own organisation. */
const selectSnapshot = Effect.gen(function* () {
  const sql = yield* ReadSql;
  const { settings, revision } = yield* GatewaySettings.read;
  const panel = yield* sql`
    SELECT credential_secret_version_id AS credential FROM integration
    WHERE id = ${settings.panelDnsIntegrationId}
  `.pipe(Rows.oneOption(CredentialRow));
  const domains = yield* sql`
    SELECT d.id, d.hostname, d.origin_lock AS originLock, u.id AS unit, u.bridge_ip AS ip,
      p.container_port AS port, i.credential_secret_version_id AS credential,
      d.redirect_to AS redirectTo, d.redirect_status AS redirectStatus,
      d.redirect_preserve_path AS redirectPreservePath
    FROM domain_claim d
    JOIN unit_port p ON p.id = d.port_id
    JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL
    LEFT JOIN integration i ON i.id = d.dns_integration_id
    WHERE d.kind = 'http' AND d.acme_state = 'active'
    ORDER BY d.hostname
  `.pipe(Rows.all(DomainRow));
  const paths = yield* sql`
    SELECT r.claim_id AS claim, r.path, r.strip_prefix AS stripPrefix, tu.id AS unit,
      tu.bridge_ip AS ip, tp.container_port AS port
    FROM domain_route r
    JOIN domain_claim d ON d.id = r.claim_id
    JOIN unit_port dp ON dp.id = d.port_id
    JOIN unit du ON du.id = dp.unit_id
    JOIN project dj ON dj.id = du.project_id
    JOIN unit_port tp ON tp.id = r.port_id AND tp.http = 1 AND tp.protocol = 'tcp'
    JOIN unit tu ON tu.id = tp.unit_id AND tu.deleted_at IS NULL
    JOIN project tj ON tj.id = tu.project_id AND tj.organisation_id = dj.organisation_id
    ORDER BY r.claim_id, r.path
  `.pipe(Rows.all(PathRow));
  const fences = yield* sql`SELECT kind, revision FROM gateway_fence`.pipe(Rows.all(FenceRow));
  const panelCredential = Option.getOrNull(panel)?.credential ?? null;
  return { settings, revision, panelCredential, domains, paths, fences };
});

const fencedIn = (fences: ReadonlyArray<typeof FenceRow.Type>) => ({
  addresses: Arr.filter(fences, ({ kind }) => kind === "address").length,
  hostnames: Arr.filter(fences, ({ kind }) => kind === "hostname").length,
});

const redirectOf = (row: typeof DomainRow.Type) =>
  row.redirectTo === null || row.redirectStatus === null
    ? null
    : {
        to: row.redirectTo,
        status: row.redirectStatus,
        preservePath: row.redirectPreservePath === true,
      };

const backoff = (failures: number) =>
  Duration.min(Duration.times(RETRY_BASE, 2 ** Math.min(failures - 1, 30)), RETRY_MAX);

const make = Effect.fn("CaddySync.make")(function* (options: CaddySyncOptions) {
  const authorizer = yield* Authorizer;
  const caddy = yield* Caddy;
  const cloudflare = yield* CloudflareIps;
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const routeSignal = yield* RouteSignal;
  const secrets = yield* Secrets;
  const lock = yield* Lease.mutex(LockOrder.Locks.gatewayDriver);

  const proxyToken = options.proxyToken ?? Redacted.make(Crypto.randomBase64Url(32));
  const proxyDigest = proxyToken.pipe(Redacted.value, Crypto.sha256Bytes);
  const accessLog = options.accessLog ?? GatewayConfig.ACCESS_LOG;
  const tlsLog = `${accessLog.slice(0, accessLog.lastIndexOf("/"))}/tls.log`;

  const state = yield* Ref.make(NOTHING_SEEN);
  const served = yield* Ref.make<ReadonlyArray<string>>([]);
  /** The last config Caddy took, which tells its revision when a later one is refused. */
  const taken = yield* Ref.make({ hash: "", revision: 0 });
  const pending = yield* Ref.make(false);
  /** Counts the gateways this one replaced: what an earlier one answered says nothing of this one. */
  const gateway = yield* Ref.make(0);

  /** Changes the status, unless the gateway numbered `seen` has been replaced since. */
  const record = Effect.fnUntraced(function* (
    seen: number,
    change: (current: GatewayStatus, now: number) => Partial<GatewayStatus>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if ((yield* Ref.get(gateway)) !== seen) return;
    yield* Ref.update(state, (current) => ({ ...current, ...change(current, now) }));
  });

  const render = Effect.fn("CaddySync.render")(function* (
    snapshot: Effect.Success<typeof selectSnapshot>,
  ) {
    const { settings, panelCredential } = snapshot;
    const tokens = new Map<Ids.SecretVersionId | null, Redacted.Redacted<string>>();
    for (const id of [panelCredential, ...Arr.map(snapshot.domains, (row) => row.credential)]) {
      if (id === null || tokens.has(id)) continue;
      const token = yield* secrets.decryptVersion(id);
      tokens.set(id, token);
    }
    const desired: GatewayConfig.Desired = {
      adminSocket: options.adminSocket,
      panel: {
        hostname: settings.panelHostname,
        port: options.panelPort,
        proxyToken,
        dnsToken: tokens.get(panelCredential) ?? null,
        originLock: settings.panelOriginLock,
      },
      cloudflare: settings.cloudflare?.ranges ?? [],
      domains: Arr.map(snapshot.domains, (row) => ({
        hostname: row.hostname,
        upstream: row,
        dnsToken: tokens.get(row.credential) ?? null,
        originLock: row.originLock,
        redirect: redirectOf(row),
        paths: Arr.map(
          Arr.filter(snapshot.paths, ({ claim }) => claim === row.id),
          (path) => ({ ...path, upstream: path }),
        ),
      })),
      accessLog,
      tlsLog,
      gatewayPorts: options.gatewayPorts,
    };
    return {
      config: GatewayConfig.render(desired),
      hostnames: GatewayConfig.servedHostnames(desired),
      secrets: Arr.map([proxyToken, ...tokens.values()], Redacted.value),
    };
  });

  const runningHash = Effect.gen(function* () {
    const running = yield* caddy.running;
    if (Option.isNone(running)) return null;
    const hash = GatewayConfig.hashOf(Redacted.value(running.value));
    return (
      hash ?? (yield* CaddyError.make({ operation: "read", detail: "Caddy's config is not JSON" }))
    );
  });

  /** Loads `config` unless Caddy runs it already. A lost reply is settled by reading Caddy again. */
  const converge = Effect.fn("CaddySync.converge")(function* (
    seen: number,
    config: GatewayConfig.Rendered,
    revision: number,
  ) {
    const running = yield* runningHash;
    const last = yield* Ref.get(taken);
    yield* record(seen, (_current, now) => ({
      appliedHash: running,
      appliedRevision: running === last.hash ? last.revision : null,
      checkedAt: now,
    }));
    if (running !== config.hash) {
      yield* caddy.load(config.json).pipe(
        Effect.catchTags({
          CaddyOffline: (lost) =>
            Effect.filterOrFail(
              runningHash,
              (after) => after === config.hash,
              () => lost,
            ),
        }),
      );
    }
    yield* Ref.set(taken, { hash: config.hash, revision });
    yield* record(seen, (current, now) => ({
      appliedHash: config.hash,
      appliedRevision: revision,
      checkedAt: now,
      lastAppliedAt: running === config.hash ? (current.lastAppliedAt ?? now) : now,
      lastError: null,
      failures: 0,
      unreachableSince: null,
      answeringSince: current.answeringSince ?? now,
    }));
  });

  const failed = Effect.fnUntraced(function* (
    seen: number,
    error: { readonly _tag: string; readonly message: string; readonly detail?: string },
    secretValues: ReadonlyArray<string>,
  ) {
    const detail = scrub(error.detail ?? error.message, secretValues);
    const { lastError } = yield* Ref.get(state);
    if (error._tag === "CaddyRejected" && lastError?.detail !== detail) {
      yield* Effect.logWarning("gateway refused its configuration; retrying", { detail });
    }
    yield* record(seen, (current, now) => ({
      lastError: { tag: error._tag, detail, at: now },
      failures: current.failures + 1,
      ...(error._tag === "CaddyOffline"
        ? { unreachableSince: current.unreachableSince ?? now, answeringSince: null }
        : error._tag === "CaddyRejected" || error._tag === "CaddyError"
          ? { unreachableSince: null, answeringSince: current.answeringSince ?? now }
          : {}),
    }));
  });

  /**
   * Hands out again the addresses and hostnames that `revision` no longer routes, unless the gateway
   * numbered `seen` was replaced since: when Caddy cannot save a config it took, it only logs that,
   * and starts again with an older one.
   */
  const liftFences = (seen: number, revision: number) =>
    commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        if ((yield* Ref.get(gateway)) === seen) {
          yield* sql`DELETE FROM gateway_fence WHERE revision <= ${revision}`;
        }
        return { result: undefined };
      }),
    );

  const pass = Effect.gen(function* () {
    const seen = yield* Ref.get(gateway);
    yield* Effect.gen(function* () {
      const { value: snapshot } = yield* readDb.snapshotRead("gateway", selectSnapshot);
      const { revision, fences } = snapshot;
      const rendered = yield* render(snapshot);
      yield* Ref.set(served, rendered.hostnames);
      yield* record(seen, () => ({
        desiredRevision: revision,
        desiredHash: rendered.config.hash,
        fenced: fencedIn(fences),
      }));
      yield* converge(seen, rendered.config, revision).pipe(
        Effect.andThen(
          fences.length === 0
            ? Effect.void
            : Effect.andThen(
                liftFences(seen, revision),
                record(seen, () => ({
                  fenced: fencedIn(Arr.filter(fences, (fence) => fence.revision > revision)),
                })),
              ),
        ),
        Effect.catch((error) => failed(seen, error, rendered.secrets)),
      );
    }).pipe(Effect.catch((error) => failed(seen, error, [])));
    return seen === (yield* Ref.get(gateway));
  }).pipe(Loops.repeat({ until: (current) => current }));

  /** Callers that wait for a running pass share the one after it. */
  const reconcile = Ref.set(pending, true).pipe(
    Effect.andThen(
      lock.use(Effect.flatMap(Ref.getAndSet(pending, false), (due) => (due ? pass : Effect.void))),
    ),
    Effect.andThen(Ref.get(state)),
  );

  const checkEvery = options.checkEvery === undefined ? Duration.seconds(30) : options.checkEvery;
  yield* Effect.gen(function* () {
    const { failures } = yield* Ref.get(state);
    const wait = failures === 0 ? checkEvery : backoff(failures);
    yield* wait === null ? routeSignal.next : Effect.timeoutOption(routeSignal.next, wait);
    yield* reconcile.pipe(Effect.withSpan("CaddySync.loopPass", { root: true }));
  }).pipe(Loops.forever, Background.forkScoped);

  const refreshCloudflare = Effect.gen(function* () {
    const ranges = yield* cloudflare.fetchRanges;
    yield* authorizer.runSystem(
      "Cloudflare ranges refreshed",
      "node.settings.update",
      {},
      Effect.fn("CaddySync.saveRanges")(function* () {
        const { settings } = yield* GatewaySettings.read;
        const known = settings.cloudflare?.ranges ?? [];
        if (Arr.makeEquivalence(Str.Equivalence)(known, ranges)) return { result: undefined };
        const now = yield* Clock.currentTimeMillis;
        yield* GatewaySettings.write({ ...settings, cloudflare: { ranges, fetchedAt: now } }, now);
        return { result: undefined, hotUpdates: [routeSignal.wake] };
      }),
    );
  });
  if (options.cloudflareEvery !== null) {
    yield* refreshCloudflare.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Cloudflare ranges could not be refreshed", { detail: error.message }),
      ),
      Effect.withSpan("CaddySync.refreshCloudflare", { root: true }),
      Effect.andThen(Effect.sleep(options.cloudflareEvery ?? Duration.hours(12))),
      Loops.forever,
      Background.forkScoped,
    );
  }
  yield* routeSignal.wake;

  return {
    wake: routeSignal.wake,
    /** Runs a pass, or joins the next one, and answers with where it left the gateway. */
    reconcileNow: Effect.tap(reconcile, ({ failures }) =>
      // The loop then retries on its own backoff.
      failures > 0 ? routeSignal.wake : Effect.void,
    ),
    status: Ref.get(state),
    /** Voids what is known of the gateway once it was replaced or restarted. */
    forget: Ref.update(gateway, (count) => count + 1).pipe(
      Effect.andThen(
        Ref.update(state, (current) => ({
          ...current,
          appliedHash: null,
          appliedRevision: null,
          checkedAt: null,
          unreachableSince: null,
          answeringSince: null,
          failures: 0,
        })),
      ),
    ),
    /** The hostnames routed over HTTPS, the panel's first. */
    served: Ref.get(served),
    /** Whether a loopback request's `X-Alloco-Proxy` header came from our Caddy. */
    verifyProxy: (presented: string | undefined) =>
      presented !== undefined && Crypto.equalDigest(proxyDigest, Crypto.sha256Bytes(presented)),
    refreshCloudflare,
  };
});

export class CaddySync extends Context.Service<CaddySync>()("alloco/domains/CaddySync", { make }) {}

export const layer = (options: CaddySyncOptions) => Layer.effect(CaddySync, make(options));
