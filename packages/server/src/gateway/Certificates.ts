/**
 * In-memory TLS certificate observer for routed hostnames. Polls loopback TLS handshakes (falling
 * back to Caddy's issuance log on failure) every minute until active, then hourly to detect expiry
 * or failed renewals.
 */
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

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

const make = Effect.fn("GatewayCertificates.make")(function* (options: Options) {
  const caddy = yield* Caddy;
  const caddySync = yield* CaddySync;
  const observed = yield* Ref.make<ReadonlyMap<string, Observed>>(new Map());

  const look = Effect.fn("GatewayCertificates.look")(function* (hostname: string) {
    const seen = yield* caddy.certificate(hostname, serverNameOf(hostname));
    const checkedAt = yield* Clock.currentTimeMillis;
    return [hostname, { seen, checkedAt }] as const;
  });

  const sweep = Effect.fn("GatewayCertificates.sweep")(function* (
    due: (previous: Observed | undefined, now: number) => boolean,
  ) {
    const routed = yield* caddySync.served;
    const now = yield* Clock.currentTimeMillis;
    const known = yield* Ref.get(observed);
    const looked = yield* Effect.forEach(
      Arr.filter(routed, (hostname) => due(known.get(hostname), now)),
      look,
      { concurrency: CONCURRENCY },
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
    yield* sweep(due).pipe(Effect.andThen(Effect.sleep(every)), Effect.forever, Effect.forkScoped);
  }

  return GatewayCertificates.of({
    of: (hostname) => Effect.map(Ref.get(observed), (all) => all.get(hostname)),
    checkNow,
  });
});

export const layer = (options: Options = {}) => Layer.effect(GatewayCertificates, make(options));
