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
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { installationId } from "#store/ReadDb.ts";

import * as GatewayConfig from "./CaddyConfig.ts";
import { type Tried, makeCaddyLoads } from "./CaddyLoads.ts";
import { Cloudflare } from "./Cloudflare.ts";
import type { CaddyFailure, CloudflareFetchError } from "./DomainErrors.ts";
import * as Identity from "./DomainIdentity.ts";
import { makeGatewayFences } from "./GatewayFences.ts";
import type { GatewayPorts } from "./GatewayPorts.ts";
import * as GatewaySettings from "./GatewaySettings.ts";
import { makeGatewaySnapshots } from "./GatewaySnapshot.ts";
import {
  type OverlayStatus,
  type GatewayStatus,
  NOT_OURS,
  NO_OVERLAY,
  makeGatewayStatus,
  scrub,
} from "./GatewayStatus.ts";
import { RouteSignal } from "./RouteSignal.ts";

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

interface Shape {
  readonly wake: Effect.Effect<void>;
  /** Runs or joins a reconcile pass and returns the resulting status. */
  readonly reconcileNow: Effect.Effect<GatewayStatus>;
  /** Forces a reconcile pass that also retries a refused overlay (e.g., after gateway restart). */
  readonly resync: Effect.Effect<GatewayStatus>;
  readonly status: Effect.Effect<GatewayStatus>;
  /**
   * Voids what Caddy was last seen running, as the gateway it was read from is gone or restarted:
   * no config counts as applied until a read of the one that took its place, and retries start over
   * from the shortest wait. A read already in flight when this runs is made again.
   */
  readonly forget: Effect.Effect<void>;
  /** Forgets the gateway only if its socket has stayed silent since the observation. */
  readonly claimRestart: (since: number) => Effect.Effect<boolean>;
  /** Hostnames served over HTTPS by the last rendered config (panel first). */
  readonly served: Effect.Effect<ReadonlyArray<string>>;
  /** Constant-time check that a loopback request's `X-Alloco-Proxy` header came from our Caddy. */
  readonly verifyProxy: (presented: string | undefined) => boolean;
  /** Fetches Cloudflare edge CIDRs and persists them if changed. */
  readonly refreshCloudflare: Effect.Effect<void, CloudflareFetchError | CommitFailure>;
}

export class CaddySync extends Context.Service<CaddySync, Shape>()("alloco/domains/CaddySync") {}

export interface CaddySyncOptions {
  readonly adminSocket: string;
  readonly panelPort: number;
  readonly gatewayPorts?: GatewayPorts | undefined;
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

const RETRY_BASE = Duration.millis(200);

const RETRY_MAX = Duration.seconds(30);

type Outcome = "applied" | "unchanged" | "rejected" | "transient" | "joined";

const make = Effect.fn("CaddySync.make")(function* (options: CaddySyncOptions) {
  const cloudflare = yield* Cloudflare;
  const authorizer = yield* Authorizer;
  const routeSignal = yield* RouteSignal;
  const {
    runPass,
    takeRead,
    stale,
    trackLoad,
    lastRead,
    state,
    observe,
    rendered,
    recordError,
    recordSynced,
    forget,
    claimRestart,
  } = yield* makeGatewayStatus;
  const { liftFences } = yield* makeGatewayFences({ stale, takeRead, state });
  const installation = yield* installationId;
  const proxyToken = options.proxyToken ?? Redacted.make(Crypto.randomBase64Url(32));
  const { readSnapshot, desiredOf } = yield* makeGatewaySnapshots({
    options,
    installation,
    proxyToken,
  });
  const { describe, settleReleased, tryBare, tryOverlay, forgetRefusals } = yield* makeCaddyLoads({
    installation,
    proxyToken,
    trackLoad,
    lastRead,
    observe,
  });
  const proxyDigest = proxyToken.pipe(Redacted.value, Crypto.sha256Bytes);
  const verifyProxy: Shape["verifyProxy"] = (presented) =>
    presented !== undefined && Crypto.equalDigest(proxyDigest, Crypto.sha256Bytes(presented));
  const lock = yield* Lease.mutex(LockOrder.Locks.gatewayDriver);
  const pending = yield* Ref.make(false);
  const forced = yield* Ref.make(false);
  const served = yield* Ref.make<ReadonlyArray<string>>([]);
  /** The running config has no marker, and the log said so since this installation's last landed. */
  const toldUnproven = yield* Ref.make(false);

  /** The overlay, or why it is unusable; none when there is no file. */
  const readOverlay: Effect.Effect<Option.Option<GatewayConfig.Overlay | string>> =
    options.readOverlay === undefined
      ? Effect.succeedNone
      : options.readOverlay.pipe(
          Effect.map(Option.map(GatewayConfig.parseOverlay)),
          Effect.catch((error) => Effect.succeedSome(`it cannot be read: ${error.message}`)),
        );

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
      const said = describe(error);
      if (error._tag !== "CaddyRejected") {
        return Effect.as(recordError(said, secretValues, true), "transient");
      }
      const detail = scrub(said.message, secretValues);
      return Effect.gen(function* () {
        const { lastError } = yield* Ref.get(state);
        if (lastError?.tag !== said._tag || lastError.detail !== detail) {
          yield* Effect.logWarning("gateway refused its configuration; retrying", { detail });
        }
        yield* recordError(said, secretValues, true);
        return "rejected" as const;
      });
    };
    const settle = (tried: Tried): Effect.Effect<Outcome> => {
      switch (tried._tag) {
        case "synced":
          return recordSynced(tried.pushed).pipe(
            // What runs now is this installation's: the next unmarked config is news.
            Effect.andThen(Ref.set(toldUnproven, false)),
            Effect.as(tried.pushed ? "applied" : "unchanged"),
          );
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
    const read = yield* Effect.map(lastRead, Option.getOrNull);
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
    const onBare = yield* tryBare(bare, before.success, secretValues);
    if (onBare._tag !== "synced" || Option.isNone(full)) {
      yield* settled(bare.hash, waiting);
      return yield* settle(onBare);
    }
    const { config, overlay: found } = full.value;
    const scrubbed = [...secretValues, ...GatewayConfig.secretsOf(found)];
    const onTop = yield* tryOverlay(config, bare.hash, scrubbed);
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
    const snapshot = yield* readSnapshot;
    const { desired, secrets: secretValues } = yield* desiredOf(snapshot);
    const overlay = yield* readOverlay;
    const outcome = yield* converge(snapshot.revision, desired, overlay, secretValues);
    yield* liftFences(snapshot);
    return outcome;
  }).pipe(
    Effect.catch((error) => Effect.as(recordError(error, [], true), "transient" as const)),
    runPass,
  );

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
            if (mustReload) yield* forgetRefusals;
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
      Effect.catch((error) =>
        Effect.logWarning("Cloudflare ranges could not be refreshed", {
          detail: error._tag === "CloudflareFetchError" ? error.detail : error._tag,
        }),
      ),
      Effect.withSpan("CaddySync.refreshCloudflare", { root: true }),
      Effect.andThen(Effect.sleep(every)),
      Loops.forever,
      Background.forkScoped,
    );
  }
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
    claimRestart,
    forget,
    served: Ref.get(served),
    verifyProxy,
    refreshCloudflare,
  });
});

export const layer = (options: CaddySyncOptions) => Layer.effect(CaddySync, make(options));
