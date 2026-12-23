/**
 * Serialized, level-triggered Caddy config reconciler. Each pass renders committed SQLite state,
 * compares its canonical hash against Caddy's running config, pushes via `/load` only on mismatch,
 * and re-reads before marking applied. Lifts `gateway_fences` only after Caddy is observed running
 * a config that no longer references the fenced address or hostname.
 */
import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import * as Crypto from "#crypto/Crypto.ts";
import * as Background from "#fibers/Background.ts";
import * as Loops from "#fibers/Loops.ts";
import * as Lease from "#locks/Lease.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import { CommitCoordinator, type CommitFailure } from "#store/Commit.ts";
import { KeyRing } from "#store/KeyRing.ts";
import { installationId, ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";

import { Caddy } from "./Caddy.ts";
import { Cloudflare } from "./Cloudflare.ts";
import * as GatewayConfig from "./Config.ts";
import { CaddyError, type CaddyFailure, type CloudflareFetchError } from "./Errors.ts";
import * as Identity from "./Identity.ts";
import { RouteSignal } from "./RouteSignal.ts";
import * as GatewaySettings from "./Settings.ts";
/**
 * Reads `gateway-overlay.json` from alloco's data directory as `readOverlay` wants it, through a
 * reader such as `Host.readFile` that refuses a symlink, a non-file or one over the size.
 */
export const overlayIn = <E extends { readonly message: string }>(
  readFile: (
    root: string,
    relPath: string,
    options: { readonly maxBytes: number },
  ) => Effect.Effect<Option.Option<{ readonly content: Uint8Array }>, E>,
  dataDir: string,
) =>
  Effect.map(
    readFile(dataDir, GatewayConfig.OVERLAY_FILE, { maxBytes: GatewayConfig.MAX_OVERLAY_BYTES }),
    Option.map((read) => read.content),
  );

/**
 * The operator's `gateway-overlay.json`: `none` without one, `applied`, `refused` (unreadable,
 * failing its check, or rejected by Caddy on top of the bare config it runs) with why, or `pending`
 * while the gateway runs no bare config to put it on.
 */
export interface OverlayStatus {
  readonly state: "none" | "applied" | "refused" | "pending";
  readonly detail: string | null;
}

/** Gateway sync state: `synced`, `pending`, `rejected` (Caddy 4xx, previous config kept), or `unreachable`. */
export type GatewayState = "synced" | "pending" | "rejected" | "unreachable";

interface GatewayStatus {
  readonly desiredRevision: number | null;
  readonly desiredHash: string | null;
  readonly appliedRevision: number | null;
  readonly appliedHash: string | null;
  readonly checkedAt: number | null;
  readonly lastAppliedAt: number | null;
  /** Last pass error with credentials scrubbed. */
  readonly lastError: {
    readonly tag: string;
    readonly detail: string;
    readonly at: number;
  } | null;
  /** Consecutive transient failures; drives exponential backoff (`RETRY_BASE * 2^(failures - 1)`). */
  readonly failures: number;
  /** Since when a pass has gone unanswered: a read or a load timed out or found no socket. */
  readonly unreachableSince: number | null;
  /** Since when every pass has had Caddy's answer; `null` while unreachable or before the first. */
  readonly answeringSince: number | null;
  /** Fenced addresses/hostnames withheld from reuse until observed absent from Caddy's running config. */
  readonly fenced: { readonly addresses: number; readonly hostnames: number };
  readonly overlay: OverlayStatus;
}

export const stateOf = (status: GatewayStatus): GatewayState => {
  if (status.unreachableSince !== null) return "unreachable";
  if (
    status.checkedAt !== null &&
    status.desiredHash !== null &&
    status.appliedHash === status.desiredHash
  ) {
    return "synced";
  }
  return status.lastError?.tag === "CaddyRejected" ? "rejected" : "pending";
};

interface Shape {
  /** Schedules a reconcile pass without waiting for it. */
  readonly wake: Effect.Effect<void>;
  /** Runs or joins a reconcile pass and returns the resulting status. */
  readonly reconcileNow: Effect.Effect<GatewayStatus>;
  /** Forces a reconcile pass that also retries previously rejected configs (e.g., after gateway restart). */
  readonly resync: Effect.Effect<GatewayStatus>;
  readonly status: Effect.Effect<GatewayStatus>;
  /**
   * Voids what Caddy was last seen running, as the gateway it was read from is gone or restarted:
   * no config counts as applied until a read of the one that took its place. A read already in
   * flight when this runs is dropped.
   */
  readonly forget: Effect.Effect<void>;
  /** Hostnames served over HTTPS by the last rendered config (panel first). */
  readonly served: Effect.Effect<ReadonlyArray<string>>;
  /** Constant-time check that a loopback request's `X-Alloco-Proxy` header came from our Caddy. */
  readonly verifyProxy: (presented: string | undefined) => boolean;
  /** Fetches Cloudflare edge CIDRs and persists them if changed. */
  readonly refreshCloudflare: Effect.Effect<void, CloudflareFetchError | CommitFailure>;
}

export class CaddySync extends Context.Service<CaddySync, Shape>()("alloco/gateway/CaddySync") {}

export interface CaddySyncOptions {
  readonly adminSocket: string;
  readonly panelPort: number;
  /** Per-boot secret Caddy attaches to panel requests; defaults to 32 random bytes. */
  readonly proxyToken?: Redacted.Redacted<string>;
  readonly accessLog?: string;
  readonly tlsLog?: string;
  /** Cloudflare refresh interval; `null` disables background refresh. */
  readonly cloudflareEvery?: Duration.Duration | null;
  /**
   * How long a healthy gateway goes between passes nothing woke; `null` waits for a wake alone.
   * Backoff retries after a failed pass run either way.
   */
  readonly checkEvery?: Duration.Duration | null;
  /**
   * Reads `gateway-overlay.json` afresh on every pass: none when it is missing. Without it, no
   * overlay is ever read.
   */
  readonly readOverlay?: Effect.Effect<Option.Option<Uint8Array>, { readonly message: string }>;
}

const ClaimRow = Schema.Struct({
  id: Ids.DomainClaimId,
  hostname: Schema.String,
  acme_state: Schema.Literals(["waiting_for_dns", "active"]),
  origin_lock: Schema.Literals([0, 1]),
  unit_id: Schema.String,
  bridge_ip: Schema.String,
  container_port: Schema.Int,
  credential: Schema.NullOr(Ids.SecretVersionId),
  redirect_to: Schema.NullOr(Schema.String),
  redirect_status: Schema.NullOr(Schema.Literals([301, 302, 307, 308])),
  redirect_preserve_path: Schema.NullOr(Schema.Literals([0, 1])),
});

const PathRow = Schema.Struct({
  claim_id: Ids.DomainClaimId,
  path: Schema.String,
  strip_prefix: Schema.Literals([0, 1]),
  unit_id: Schema.String,
  bridge_ip: Schema.String,
  container_port: Schema.Int,
});
type PathRow = typeof PathRow.Type;

type RouteRow = typeof ClaimRow.Type & { readonly paths: ReadonlyArray<PathRow> };

const FenceRow = Schema.Struct({
  kind: Schema.Literals(["address", "hostname"]),
  value: Schema.String,
  revision: Schema.Int,
});
type FenceRow = typeof FenceRow.Type;

interface Snapshot {
  readonly revision: number;
  readonly settings: GatewaySettings.Settings;
  readonly routes: ReadonlyArray<RouteRow>;
  readonly fences: ReadonlyArray<FenceRow>;
  /** Token version of the panel's DNS-01 integration. */
  readonly panelCredential: Ids.SecretVersionId | null;
}

/** Selects only `active` claims so `waiting_for_dns` domains never decrypt DNS credentials. */
const selectClaims = SqlClient.SqlClient.use(
  (sql) => sql`
    SELECT d.id, d.hostname, d.acme_state, d.origin_lock, u.id AS unit_id, u.bridge_ip,
      p.container_port, i.credential_secret_version_id AS credential,
      d.redirect_to, d.redirect_status, d.redirect_preserve_path
    FROM domain_claim d
    JOIN unit_port p ON p.id = d.port_id
    JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL
    LEFT JOIN integration i ON i.id = d.dns_integration_id
    WHERE d.kind = 'http' AND d.acme_state = 'active'
    ORDER BY d.hostname
  `,
).pipe(Rows.all(ClaimRow));

/**
 * Path routes of active claims to live HTTP ports of the claim's own organisation: a route whose
 * target left it is never rendered, whatever let it be stored.
 */
const selectPaths = SqlClient.SqlClient.use(
  (sql) => sql`
    SELECT r.claim_id, r.path, r.strip_prefix, tu.id AS unit_id, tu.bridge_ip, tp.container_port
    FROM domain_route r
    JOIN domain_claim d ON d.id = r.claim_id AND d.kind = 'http' AND d.acme_state = 'active'
      AND d.redirect_to IS NULL
    JOIN unit_port dp ON dp.id = d.port_id
    JOIN unit du ON du.id = dp.unit_id
    JOIN project dj ON dj.id = du.project_id
    JOIN unit_port tp ON tp.id = r.port_id AND tp.http = 1 AND tp.protocol = 'tcp'
    JOIN unit tu ON tu.id = tp.unit_id AND tu.deleted_at IS NULL
    JOIN project tj ON tj.id = tu.project_id AND tj.organisation_id = dj.organisation_id
    ORDER BY r.claim_id, r.path
  `,
).pipe(Rows.all(PathRow));

const selectRoutes = Effect.zipWith(selectClaims, selectPaths, (claims, paths) =>
  Arr.map(claims, (claim): RouteRow => ({
    ...claim,
    paths: Arr.filter(paths, (path) => path.claim_id === claim.id),
  })),
);

const CredentialRow = Schema.Struct({ credential: Schema.NullOr(Ids.SecretVersionId) });

const selectCredential = (integration: Ids.IntegrationId | null) =>
  integration === null
    ? Effect.succeed(null)
    : SqlClient.SqlClient.use(
        (sql) => sql`
          SELECT credential_secret_version_id AS credential FROM integration
          WHERE id = ${integration}
        `,
      ).pipe(
        Rows.oneOption(CredentialRow),
        Effect.map((row) => (row._tag === "None" ? null : row.value.credential)),
      );

const selectFences = SqlClient.SqlClient.use(
  (sql) => sql`SELECT kind, value, revision FROM gateway_fence ORDER BY kind, value`,
).pipe(Rows.all(FenceRow));

const escaped = (text: string) => Str.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")(text);

/** Matches `value` as a complete IP address or hostname token in `config` (avoids prefix/suffix false positives). */
export const names = (config: string, value: string) =>
  new RegExp(`(?<![\\w.*-])${escaped(value)}(?![\\w-]|\\.\\w)`, "iu").test(config);

/** Returns fences at or below `revision` that no longer appear in Caddy's observed `running` config. */
export const lifted = (
  fences: ReadonlyArray<FenceRow>,
  revision: number,
  running: string | null,
): ReadonlyArray<FenceRow> =>
  Arr.filter(
    fences,
    (fence) => fence.revision <= revision && (running === null || !names(running, fence.value)),
  );

const countOf = (fences: ReadonlyArray<FenceRow>) => ({
  addresses: Arr.filter(fences, (fence) => fence.kind === "address").length,
  hostnames: Arr.filter(fences, (fence) => fence.kind === "hostname").length,
});

const REDACTED = "‹redacted›";
const RETRY_BASE = Duration.millis(200);
const RETRY_MAX = Duration.seconds(30);

/** `lastError.tag` when the responding gateway belongs to a different installation. */
export const NOT_OURS = "GatewayNotOurs";

const unanswered = (error: { readonly _tag: string }) => error._tag === "CaddyOffline";
/** Failures that are Caddy's own answer, unlike a database or credential failure before asking it. */
const answeredBy = (error: { readonly _tag: string }) =>
  error._tag === "CaddyRejected" || error._tag === "CaddyError" || error._tag === NOT_OURS;

/** A pass Caddy answered to the end, so a read answered while its load hangs does not count. */
const answered = (current: GatewayStatus, now: number) => ({
  unreachableSince: null,
  answeringSince: current.unreachableSince === null ? (current.answeringSince ?? now) : now,
});

/** Scrubs secrets from Caddy error messages because Caddy may echo rejected config fragments. */
const scrub = (detail: string, secrets: ReadonlyArray<string>) =>
  Arr.reduce(
    // Longest first: a secret holding another never leaves its tail behind.
    Arr.sort(secrets, Order.flip(Order.mapInput(Order.Number, (secret: string) => secret.length))),
    detail,
    (text, secret) => (secret === "" ? text : Str.replaceAll(secret, REDACTED)(text)),
  );

const tlsLogBeside = (accessLog: string) =>
  `${accessLog.slice(0, accessLog.lastIndexOf("/"))}/tls.log`;

type Outcome = "applied" | "unchanged" | "rejected" | "transient" | "joined";

/** One config tried on Caddy: running it, refused now or on an earlier pass, or not reached. */
type Tried =
  | { readonly _tag: "synced"; readonly pushed: boolean }
  | { readonly _tag: "rejected"; readonly error: CaddyFailure; readonly detail: string }
  | { readonly _tag: "skipped"; readonly detail: string; readonly at: number }
  | { readonly _tag: "failed"; readonly error: CaddyFailure };

const NO_OVERLAY: OverlayStatus = { state: "none", detail: null };
/** Refused configs remembered, so a pass sends neither a refused bare config nor a refused overlay again. */
const REFUSALS_KEPT = 2;
/** An overlay Caddy refused is tried again this long after, as what it needs may have come up since. */
const OVERLAY_RETRY = Duration.minutes(5);

/** The config Caddy ran before a release took its log files, and the hash of that release's step. */
interface Released {
  readonly hash: string;
  readonly config: Redacted.Redacted<string>;
  readonly step: string;
}

/** A saved release as a restart finds it, and the key it is saved under, if any. */
interface Recovered {
  readonly saved: string | null;
  readonly release: Option.Option<Released>;
}

const make = Effect.fn("CaddySync.make")(function* (options: CaddySyncOptions) {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const caddy = yield* Caddy;
  const cloudflare = yield* Cloudflare;
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;
  const commits = yield* CommitCoordinator;
  const keyRing = yield* KeyRing;
  const installation = yield* installationId;

  const accessLog = options.accessLog ?? GatewayConfig.ACCESS_LOG;
  const tlsLog = options.tlsLog ?? tlsLogBeside(accessLog);
  const proxyToken = options.proxyToken ?? Redacted.make(Crypto.randomBase64Url(32));
  const proxyDigest = proxyToken.pipe(Redacted.value, Crypto.sha256Bytes);
  const verifyProxy: Shape["verifyProxy"] = (presented) =>
    presented !== undefined && Crypto.equalDigest(proxyDigest, Crypto.sha256Bytes(presented));

  const state = yield* Ref.make<GatewayStatus>({
    desiredRevision: null,
    desiredHash: null,
    appliedRevision: null,
    appliedHash: null,
    checkedAt: null,
    lastAppliedAt: null,
    lastError: null,
    failures: 0,
    unreachableSince: null,
    answeringSince: null,
    fenced: { addresses: 0, hostnames: 0 },
    overlay: NO_OVERLAY,
  });
  /**
   * Rejected config hashes, with Caddy's scrubbed reason and when: skipped until config changes or
   * `resync` clears them, an overlaid one only until `OVERLAY_RETRY` has passed.
   */
  const refused = yield* Ref.make<
    ReadonlyMap<string, { readonly detail: string; readonly at: number }>
  >(new Map());
  const rendered = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const lock = yield* Lease.mutex(LockOrder.Locks.gatewayDriver);
  const pending = yield* Ref.make(false);
  const forced = yield* Ref.make(false);
  const served = yield* Ref.make<ReadonlyArray<string>>([]);
  const lastRead = yield* Ref.make<Option.Option<string | null>>(Option.none());
  /** The running config has no marker, and the log said so since this installation's last landed. */
  const toldUnproven = yield* Ref.make(false);
  const releaseAad = {
    table: "installation",
    rowId: installation,
    scope: "node",
    keyName: "gateway-release",
  };
  const keyOf = (release: Option.Option<Released>) =>
    Option.getOrNull(Option.map(release, (was) => `${was.hash} ${was.step}`));
  /**
   * Recovers the release a previous run saved. Its config carries that run's proxy token, which
   * this one no longer accepts: the token is swapped for this run's before it is ever loaded back.
   * What cannot be read is dropped, and the next pass deletes it.
   */
  const recovered = yield* readDb.read(GatewaySettings.readRelease).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<Recovered>({ saved: null, release: Option.none() }),
        onSome: (stored) =>
          Effect.map(keyRing.open(releaseAad, stored.sealed), (sealed): Recovered => {
            const config = GatewayConfig.withProxyToken(Redacted.value(sealed), proxyToken);
            return {
              saved: `${stored.hash} ${stored.step}`,
              release: Option.some<Released>({
                hash: GatewayConfig.hashOf(config) ?? stored.hash,
                config: Redacted.make(config),
                step: stored.step,
              }),
            };
          }),
      }),
    ),
    Effect.catch((error) =>
      Effect.as(Effect.logWarning("gateway log release not recovered", error), {
        saved: "unreadable",
        release: Option.none(),
      } satisfies Recovered),
    ),
  );
  /**
   * Kept from before a release's `step` is sent for as long as Caddy may run that step: a lost
   * reply leaves it unknown whether it does. Saved, as Caddy keeps running the step when alloco
   * stops before putting the logs back.
   */
  const released = yield* Ref.make(recovered.release);
  /** The key of the release saved on disk, which lags `released` while saving it fails. */
  const saved = yield* Ref.make<string | null>(recovered.saved);

  /** Saves `next` before it stands: a release's step is not sent unless the config to undo it is kept. */
  const setReleased = Effect.fn("CaddySync.setReleased")(function* (next: Option.Option<Released>) {
    if (keyOf(next) !== (yield* Ref.get(saved))) {
      const stored = Option.isNone(next)
        ? Option.none()
        : Option.some<GatewaySettings.Release>({
            hash: next.value.hash,
            step: next.value.step,
            sealed: yield* keyRing.seal(releaseAad, next.value.config),
          });
      yield* commits.commit(Effect.as(GatewaySettings.writeRelease(stored), { result: undefined }));
      yield* Ref.set(saved, keyOf(next));
    }
    yield* Ref.set(released, next);
  });

  /**
   * Moves `released` back once Caddy is off the step. Saving it is best effort: a release left
   * saved names a step Caddy does not run, which the next pass saves again.
   */
  const dropReleased = (next: Option.Option<Released> = Option.none()) =>
    setReleased(next).pipe(
      Effect.catch((error) =>
        Ref.set(released, next).pipe(
          Effect.andThen(Effect.logWarning("gateway log release not forgotten", error)),
        ),
      ),
    );

  const readSnapshot = readDb
    .snapshotRead(
      "gateway",
      Effect.gen(function* () {
        const stored = yield* GatewaySettings.read;
        const routes = yield* selectRoutes;
        const fences = yield* selectFences;
        const panelCredential =
          stored.settings.panelHostname === null
            ? null
            : yield* selectCredential(stored.settings.panelDnsIntegrationId);
        return { stored, routes, fences, panelCredential };
      }),
    )
    .pipe(
      Effect.map(({ value }): Snapshot => ({
        revision: value.stored.revision,
        settings: value.stored.settings,
        routes: value.routes,
        fences: value.fences,
        panelCredential: value.panelCredential,
      })),
    );

  const desiredOf = Effect.fn("CaddySync.desiredOf")(function* (snapshot: Snapshot) {
    const ids = Arr.dedupe([
      ...(snapshot.panelCredential === null ? [] : [snapshot.panelCredential]),
      ...Arr.flatMap(snapshot.routes, (row) => (row.credential === null ? [] : [row.credential])),
    ]);
    const opened = yield* Effect.forEach(
      ids,
      (id) => Effect.map(secrets.decryptVersion(id), (token) => [id, token] as const),
      { concurrency: 1 },
    );
    const tokens = new Map(opened);
    const domains = Arr.map(snapshot.routes, (row): GatewayConfig.DomainRoute => ({
      hostname: row.hostname,
      upstream: { ip: row.bridge_ip, port: row.container_port, unit: row.unit_id },
      acmeState: row.acme_state,
      dnsToken: row.credential === null ? null : (tokens.get(row.credential) ?? null),
      originLock: row.origin_lock === 1,
      redirect:
        row.redirect_to === null || row.redirect_status === null
          ? null
          : {
              to: row.redirect_to,
              status: row.redirect_status,
              preservePath: row.redirect_preserve_path === 1,
            },
      paths: Arr.map(row.paths, (path) => ({
        path: path.path,
        upstream: { ip: path.bridge_ip, port: path.container_port, unit: path.unit_id },
        stripPrefix: path.strip_prefix === 1,
      })),
    }));
    const desired: GatewayConfig.Desired = {
      installation,
      adminSocket: options.adminSocket,
      panel: {
        hostname: snapshot.settings.panelHostname,
        port: options.panelPort,
        proxyToken,
        dnsToken:
          snapshot.panelCredential === null ? null : (tokens.get(snapshot.panelCredential) ?? null),
        originLock: snapshot.settings.panelOriginLock,
      },
      cloudflare: snapshot.settings.cloudflare?.ranges ?? [],
      domains,
      accessLog,
      tlsLog,
    };
    return {
      desired,
      secrets: [Redacted.value(proxyToken), ...Arr.map([...tokens.values()], Redacted.value)],
    };
  });

  /** Bumped by `forget`: a read begun under an older gateway says nothing of this one. */
  const gateways = yield* Ref.make(0);

  const recordSeen = Effect.fn("CaddySync.recordSeen")(function* (
    running: string | null,
    gateway: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const revisions = yield* Ref.get(rendered);
    if ((yield* Ref.get(gateways)) !== gateway) return;
    yield* Ref.update(state, (current) => ({
      ...current,
      appliedHash: running,
      appliedRevision: running === null ? null : (revisions.get(running) ?? null),
      checkedAt: now,
    }));
  });

  const forget: Shape["forget"] = Ref.update(gateways, (gateway) => gateway + 1).pipe(
    Effect.andThen(
      Ref.update(state, (current) => ({
        ...current,
        appliedHash: null,
        appliedRevision: null,
        checkedAt: null,
      })),
    ),
  );

  const recordSynced = (pushed: boolean) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.update(state, (current) => ({
        ...current,
        lastAppliedAt: pushed || current.lastAppliedAt === null ? now : current.lastAppliedAt,
        lastError: null,
        failures: 0,
        ...answered(current, now),
      })),
    );

  const recordError = (
    error: { readonly _tag: string; readonly message: string },
    secretValues: ReadonlyArray<string>,
    transient: boolean,
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.update(state, (current) => ({
        ...current,
        lastError: { tag: error._tag, detail: scrub(error.message, secretValues), at: now },
        failures: transient ? current.failures + 1 : 0,
        ...(unanswered(error)
          ? { unreachableSince: current.unreachableSince ?? now, answeringSince: null }
          : answeredBy(error)
            ? answered(current, now)
            : {}),
      })),
    );

  /**
   * Caddy answered this pass and still holds the refusal of an earlier one, which a pass that went
   * unanswered in between may have written over.
   */
  const recordRefusalStands = (detail: string, at: number) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.update(state, (current) => ({
        ...current,
        lastError: { tag: "CaddyRejected", detail, at },
        failures: 0,
        ...answered(current, now),
      })),
    );

  const observe = Effect.flatMap(Ref.get(gateways), (gateway) =>
    caddy.running.pipe(
      Effect.tap((running) =>
        Ref.set(lastRead, Option.some(running.pipe(Option.map(Redacted.value), Option.getOrNull))),
      ),
      Effect.flatMap((running) => {
        if (Option.isNone(running)) return Effect.succeed(null);
        const hash = running.value.pipe(Redacted.value, GatewayConfig.hashOf);
        return hash === undefined
          ? CaddyError.make({ operation: "read", detail: "Caddy's config is not JSON" })
          : Effect.succeed(hash);
      }),
      Effect.tap((running) => recordSeen(running, gateway)),
    ),
  );

  /** Deletes fences matching the exact revision read, preserving any fence bumped by a newer drop. */
  const unfence = (fences: ReadonlyArray<FenceRow>) =>
    commits
      .commit(
        SqlClient.SqlClient.use((sql) =>
          Effect.forEach(
            fences,
            (fence) => sql`
              DELETE FROM gateway_fence
              WHERE kind = ${fence.kind} AND value = ${fence.value} AND revision = ${fence.revision}
            `,
            { concurrency: 1, discard: true },
          ),
        ).pipe(Effect.as({ result: true })),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.as(Effect.logWarning("gateway fences not lifted", error), false),
        ),
      );

  const liftFences = Effect.fn("CaddySync.liftFences")(function* (snapshot: Snapshot) {
    const read = yield* Ref.getAndSet(lastRead, Option.none());
    const lifting = Option.match(read, {
      onNone: (): ReadonlyArray<FenceRow> => [],
      onSome: (running) => lifted(snapshot.fences, snapshot.revision, running),
    });
    const done = lifting.length > 0 && (yield* unfence(lifting));
    const left = done
      ? Arr.filter(snapshot.fences, (fence) => !lifting.includes(fence))
      : snapshot.fences;
    yield* Ref.update(state, (current) => ({ ...current, fenced: countOf(left) }));
  });

  /** The overlay, or why it is unusable; none when there is no file. */
  const readOverlay: Effect.Effect<Option.Option<GatewayConfig.Overlay | string>> =
    options.readOverlay === undefined
      ? Effect.succeedNone
      : options.readOverlay.pipe(
          Effect.map(Option.map(GatewayConfig.parseOverlay)),
          Effect.catch((error) => Effect.succeedSome(`it cannot be read: ${error.message}`)),
        );

  const describe = (error: CaddyFailure) => ({
    _tag: error._tag,
    message: error._tag === "CaddyOffline" ? error.message : error.detail,
  });

  /** Loads `config`. Unless Caddy refuses it, what Caddy runs is unknown until it is read again. */
  const send = (config: Redacted.Redacted<string>) =>
    Effect.result(caddy.load(config)).pipe(
      Effect.tap((result) =>
        Result.isFailure(result) && result.failure._tag === "CaddyRejected"
          ? Effect.void
          : Ref.set(lastRead, Option.none()),
      ),
    );

  /**
   * Caddy reuses a log file's open writer across a config reload, with the rotation it was opened
   * with, so a changed rotation takes effect only once a load has left the file out. When the config
   * about to be pushed asks another rotation of a file the running one holds, that load is made
   * first, unlogging for as long as the second takes. That load is not saved for a restart to resume,
   * and a refusal of it is not the push's to stop: the config still goes, and the files keep their
   * rotation. If Caddy then refuses the config, the config it ran before is loaded again, even when
   * the reply to the first load was lost or alloco restarted in between.
   */
  const releaseStaleLogs = Effect.fn("CaddySync.releaseStaleLogs")(function* (
    config: GatewayConfig.Rendered,
    secretValues: ReadonlyArray<string>,
  ) {
    const read = yield* Ref.get(lastRead);
    const held = Option.getOrNull(Option.flatMap(read, Option.fromNullishOr));
    if (held === null) return;
    const desired = Redacted.value(config.json);
    const files = GatewayConfig.staleLogFiles(held, desired);
    if (files.length === 0) return;
    const step = GatewayConfig.withoutLogFiles(desired, files);
    // Caddy running an earlier step still has the config from before that one to go back to.
    const prior = yield* Ref.get(released);
    const hash = Option.isSome(prior) ? prior.value.hash : GatewayConfig.hashOf(held);
    const stepHash = GatewayConfig.hashOf(step);
    const saved = yield* Effect.result(
      setReleased(
        hash === undefined || stepHash === undefined
          ? Option.none()
          : Option.some({
              hash,
              config: Option.isSome(prior) ? prior.value.config : Redacted.make(held),
              step: stepHash,
            }),
      ),
    );
    if (Result.isFailure(saved)) {
      yield* Effect.logWarning("gateway log files not released", { files, detail: saved.failure });
      return;
    }
    const result = yield* send(Redacted.make(step));
    if (Result.isSuccess(result)) {
      yield* Effect.logInfo("gateway log files released to take a new rotation", { files });
      return;
    }
    if (result.failure._tag === "CaddyRejected") yield* dropReleased(prior);
    yield* Effect.logWarning("gateway log files not released", {
      files,
      detail: scrub(describe(result.failure).message, secretValues),
    });
  });

  /**
   * After Caddy refused the config that followed a release, loads the one it ran before, so the
   * gateway is not left without logs. The error is a failure of the pass, not a refusal of the
   * config: the config is tried again, with the files still released, until Caddy takes it.
   */
  const restoreReleased = Effect.fn("CaddySync.restoreReleased")(function* (
    refusal: string,
    secretValues: ReadonlyArray<string>,
  ) {
    const held = yield* Ref.get(released);
    if (Option.isNone(held)) return Result.succeed(undefined);
    const result = yield* send(held.value.config);
    // Caddy may have run the load whose reply was lost: what it runs says whether the logs are back.
    const back =
      Result.isSuccess(result) ||
      (yield* Effect.result(observe).pipe(Effect.map(Result.getOrUndefined))) === held.value.hash;
    if (back) {
      yield* dropReleased();
      yield* Effect.logWarning("gateway log files put back: Caddy refused the new config", {
        detail: refusal,
      });
      return Result.succeed(undefined);
    }
    const detail = scrub(describe(result.failure).message, secretValues);
    return Result.fail(
      result.failure._tag === "CaddyOffline"
        ? result.failure
        : CaddyError.make({
            operation: "load",
            detail: `Caddy refused the config (${refusal}), and the log files it let go could not be put back: ${detail}`,
          }),
    );
  });

  /**
   * Forgets a release once Caddy runs anything but its step, and saves that again when an earlier
   * save failed, before any early return: a pass that finds Caddy synced must still retry it.
   */
  const settleReleased = Effect.fn("CaddySync.settleReleased")(function* (running: string | null) {
    const was = yield* Ref.get(released);
    yield* dropReleased(Option.filter(was, (release) => release.step === running));
  });

  /** Brings Caddy to `config`, unless it already runs it or refused it before, `retry` ago at most. */
  const tryLoad = Effect.fn("CaddySync.tryLoad")(function* (
    config: GatewayConfig.Rendered,
    running: string | null,
    secretValues: ReadonlyArray<string>,
    retry?: Duration.Duration,
  ) {
    yield* settleReleased(running);
    if (running === config.hash) return { _tag: "synced", pushed: false } satisfies Tried;
    const now = yield* Clock.currentTimeMillis;
    const before = (yield* Ref.get(refused)).get(config.hash);
    if (
      before !== undefined &&
      (retry === undefined || now - before.at < Duration.toMillis(retry))
    ) {
      return { _tag: "skipped", detail: before.detail, at: before.at } satisfies Tried;
    }
    yield* releaseStaleLogs(config, secretValues);
    const loaded = yield* send(config.json);
    if (Result.isFailure(loaded) && loaded.failure._tag === "CaddyRejected") {
      const detail = scrub(describe(loaded.failure).message, secretValues);
      const restored = yield* restoreReleased(detail, secretValues);
      if (Result.isFailure(restored))
        return { _tag: "failed", error: restored.failure } satisfies Tried;
      yield* Ref.update(
        refused,
        (known) =>
          new Map(
            [
              ...Arr.filter([...known], ([hash]) => hash !== config.hash),
              [config.hash, { detail, at: now }] as const,
            ].slice(-REFUSALS_KEPT),
          ),
      );
      return { _tag: "rejected", error: loaded.failure, detail } satisfies Tried;
    }
    // Verify by reading back Caddy's active config even if `/load` failed mid-reply.
    const after = yield* Effect.result(observe);
    if (Result.isSuccess(after) && after.success === config.hash) {
      yield* dropReleased();
      return { _tag: "synced", pushed: true } satisfies Tried;
    }
    const error = Result.isFailure(loaded)
      ? loaded.failure
      : Result.isFailure(after)
        ? after.failure
        : CaddyError.make({
            operation: "load",
            detail: "Caddy answered the load but does not run the config it was sent",
          });
    return { _tag: "failed", error } satisfies Tried;
  });

  /**
   * Brings Caddy to the bare config, which it autosaves, and only then loads the operator's
   * overlay on top of it, which it does not: a restart resumes the bare config of the same desired
   * state, and an overlay Caddy refuses leaves the bare config serving. The bare config failing is
   * the gateway's failure, and the overlay waits on it.
   */
  const converge = Effect.fn("CaddySync.converge")(function* (
    revision: number,
    desired: GatewayConfig.Desired,
    overlay: Option.Option<GatewayConfig.Overlay | string>,
    secretValues: ReadonlyArray<string>,
  ) {
    const bare = GatewayConfig.render(desired);
    const full = Option.map(
      Option.filter(overlay, (found): found is GatewayConfig.Overlay => typeof found !== "string"),
      (found) => ({ overlay: found, config: GatewayConfig.render({ ...desired, overlay: found }) }),
    );
    const unreadable = Option.getOrNull(Option.filter(overlay, Predicate.isString));
    /** The overlay's state while Caddy has not confirmed the bare config running. */
    const waiting: OverlayStatus =
      unreadable !== null
        ? { state: "refused", detail: unreadable }
        : Option.isSome(overlay)
          ? { state: "pending", detail: null }
          : NO_OVERLAY;
    const settled = (hash: string, overlayStatus: OverlayStatus) =>
      Ref.update(state, (current) => ({ ...current, desiredHash: hash, overlay: overlayStatus }));
    yield* Ref.set(served, GatewayConfig.servedHostnames(desired));
    yield* Ref.update(
      rendered,
      (known) =>
        new Map(
          [
            ...known,
            [bare.hash, revision] as const,
            ...Option.match(full, {
              onNone: () => [],
              onSome: ({ config }) => [[config.hash, revision] as const],
            }),
          ].slice(-8),
        ),
    );
    const wanted = Option.getOrElse(
      Option.map(full, ({ config }) => config.hash),
      () => bare.hash,
    );
    yield* Ref.update(state, (current) => ({
      ...current,
      desiredRevision: revision,
      desiredHash: wanted,
    }));
    const fail = (error: CaddyFailure): Effect.Effect<Outcome> => {
      const rejected = error._tag === "CaddyRejected";
      return Effect.as(
        recordError(describe(error), secretValues, !rejected),
        rejected ? "rejected" : "transient",
      );
    };
    const settle = (tried: Tried): Effect.Effect<Outcome> => {
      switch (tried._tag) {
        case "synced":
          return recordSynced(tried.pushed).pipe(
            // What runs now is this installation's: the next unmarked config is news.
            Effect.andThen(Ref.set(toldUnproven, false)),
            Effect.as(tried.pushed ? "applied" : "unchanged"),
          );
        case "skipped":
          return Effect.as(recordRefusalStands(tried.detail, tried.at), "rejected");
        case "rejected":
        case "failed":
          return fail(tried.error);
      }
    };
    const before = yield* Effect.result(observe);
    if (Result.isFailure(before)) {
      yield* settled(wanted, waiting);
      return yield* fail(before.failure);
    }
    const read = yield* Effect.map(Ref.get(lastRead), Option.getOrNull);
    const owner = Identity.whose(installation, { config: read });
    // A config no marker proves this installation's is configured over, as an empty one is: say
    // what was seen, once, since it may be somebody's.
    const unproven = owner.kind === "unproven" && read !== null;
    if (unproven && !(yield* Ref.getAndSet(toldUnproven, true))) {
      yield* Effect.logWarning("running gateway config has no installation marker", {
        adminSocket: options.adminSocket,
      });
    }
    if (owner.kind === "foreign") {
      yield* settled(wanted, waiting);
      yield* recordError(
        {
          _tag: NOT_OURS,
          message: `${Identity.describe(owner)} gateway is using ${options.adminSocket}. Check which gateway is running.`,
        },
        secretValues,
        false,
      );
      return "rejected";
    }
    if (Option.isSome(full) && before.success === full.value.config.hash) {
      yield* settleReleased(before.success);
      yield* settled(wanted, {
        state: "applied",
        detail: GatewayConfig.describeOverlay(full.value.overlay),
      });
      return yield* settle({ _tag: "synced", pushed: false });
    }
    const onBare = yield* tryLoad(bare, before.success, secretValues);
    if (onBare._tag !== "synced" || Option.isNone(full)) {
      yield* settled(bare.hash, waiting);
      return yield* settle(onBare);
    }
    const { config, overlay: found } = full.value;
    const scrubbed = [...secretValues, ...GatewayConfig.secretsOf(found)];
    const onTop = yield* tryLoad(config, bare.hash, scrubbed, OVERLAY_RETRY);
    switch (onTop._tag) {
      case "synced":
        yield* settled(config.hash, {
          state: "applied",
          detail: GatewayConfig.describeOverlay(found),
        });
        return yield* settle(onTop);
      case "failed":
        yield* settled(config.hash, { state: "pending", detail: null });
        return yield* settle(onTop);
      case "rejected":
      case "skipped":
        yield* settled(bare.hash, {
          state: "refused",
          detail: `Caddy refused it: ${onTop.detail}`,
        });
        return yield* settle(onBare);
    }
  });

  const pass: Effect.Effect<Outcome> = Effect.gen(function* () {
    yield* Ref.set(lastRead, Option.none());
    const snapshot = yield* readSnapshot;
    const { desired, secrets: secretValues } = yield* desiredOf(snapshot);
    const overlay = yield* readOverlay;
    const outcome = yield* converge(snapshot.revision, desired, overlay, secretValues);
    yield* liftFences(snapshot);
    return outcome;
  }).pipe(Effect.catch((error) => Effect.as(recordError(error, [], true), "transient" as const)));

  /** Coalesces concurrent callers so the last arrival runs one trailing pass under the mutex. */
  const reconcileWith = (force: boolean): Effect.Effect<Outcome> =>
    (force ? Ref.set(forced, true) : Effect.void).pipe(
      Effect.andThen(Ref.set(pending, true)),
      Effect.andThen(
        lock.use(() =>
          Effect.gen(function* () {
            const mustReload = yield* Ref.getAndSet(forced, false);
            const due = yield* Ref.getAndSet(pending, false);
            if (!due && !mustReload) return "joined" as const;
            if (mustReload) yield* Ref.set(refused, new Map());
            return yield* pass;
          }),
        ),
      ),
    );

  const reconcile: Effect.Effect<Outcome> = reconcileWith(false);

  const backoff = (failures: number) =>
    Duration.min(Duration.times(RETRY_BASE, 2 ** Math.min(failures - 1, 30)), RETRY_MAX);

  const checkEvery = options.checkEvery === undefined ? Duration.seconds(30) : options.checkEvery;
  const loopOnce = Effect.gen(function* () {
    const { failures } = yield* Ref.get(state);
    const wait = failures === 0 ? checkEvery : backoff(failures);
    yield* wait === null
      ? routeSignal.next
      : routeSignal.next.pipe(
          Effect.timeoutOrElse({ duration: wait, orElse: () => Ref.set(pending, true) }),
        );
    // This loop outlives the span the layer is built under: each pass starts its own trace.
    yield* reconcile.pipe(Effect.withSpan("CaddySync.loopPass", { root: true }));
  });

  const refreshCloudflare: Shape["refreshCloudflare"] = Effect.gen(function* () {
    const fetched = yield* cloudflare.fetchRanges;
    const ranges = [...fetched.v4, ...fetched.v6];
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

  const status = Ref.get(state);

  yield* Loops.forever(loopOnce).pipe(Background.forkScoped);
  if (options.cloudflareEvery !== null) {
    const every = options.cloudflareEvery ?? Duration.hours(12);
    yield* refreshCloudflare.pipe(
      Effect.catch((error) => recordError(error, [], false)),
      Effect.withSpan("CaddySync.refreshCloudflare", { root: true }),
      Effect.andThen(Effect.sleep(every)),
      Loops.forever,
      Background.forkScoped,
    );
  }
  // Trigger an initial boot pass to reconcile committed state.
  yield* routeSignal.wake;

  // Wake the loop after an out-of-band pass fails so backoff retries are scheduled.
  const retriedOnFailure = Effect.flatMap(status, (current) =>
    current.failures > 0 ? routeSignal.wake : Effect.void,
  );

  return CaddySync.of({
    wake: routeSignal.wake,
    reconcileNow: reconcile.pipe(Effect.andThen(retriedOnFailure), Effect.andThen(status)),
    resync: reconcileWith(true).pipe(Effect.andThen(retriedOnFailure), Effect.andThen(status)),
    status,
    forget,
    served: Ref.get(served),
    verifyProxy,
    refreshCloudflare,
  });
});

export const layer = (options: CaddySyncOptions) => Layer.effect(CaddySync, make(options));
