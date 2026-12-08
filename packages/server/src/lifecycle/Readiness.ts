/**
 * Live node readiness checks for `/v1/readyz`, `HEALTHCHECK`, installer/updater, and Node Health:
 * verifies SQLite read/write, a rootful Docker daemon, and a running managed gateway with applied config.
 */
import type { Catalog, ReadinessCheck, System } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { Engine } from "#engine/Engine.ts";
import { CaddyContainer, MAX_ADMIN_RESTARTS } from "#gateway/CaddyContainer.ts";
import { CaddySync, stateOf } from "#gateway/CaddySync.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as ReadDb from "#store/ReadDb.ts";

const CHECK_TIMEOUT = Duration.seconds(2);

const bounded = <R>(name: ReadinessCheck["name"], check: Effect.Effect<ReadinessCheck, never, R>) =>
  check.pipe(
    Effect.timeoutOrElse({
      duration: CHECK_TIMEOUT,
      orElse: () =>
        Effect.succeed<ReadinessCheck>({
          name,
          ready: false,
          detail: `No response within ${Duration.format(CHECK_TIMEOUT)}`,
        }),
    }),
  );

const failed = (name: ReadinessCheck["name"]) => (error: { readonly message: string }) =>
  ({ name, ready: false, detail: error.message }) satisfies ReadinessCheck;

const store = bounded(
  "store",
  ReadDb.installationId.pipe(
    Effect.andThen(Effect.flatMap(CommitCoordinator, (commits) => commits.refusing)),
    Effect.match({
      onFailure: failed("store"),
      onSuccess: (refusing): ReadinessCheck =>
        Option.match(refusing, {
          onNone: () => ({ name: "store", ready: true, detail: "Database readable" }),
          onSome: (why) => ({
            name: "store",
            ready: false,
            detail: `Database refuses writes: ${why}`,
          }),
        }),
    }),
  ),
);

const engine = bounded(
  "engine",
  Effect.flatMap(Engine, (live) => live.info).pipe(
    Effect.match({
      onFailure: failed("engine"),
      onSuccess: (info): ReadinessCheck =>
        info.rootless
          ? { name: "engine", ready: false, detail: "Docker is rootless. Use a rootful daemon." }
          : { name: "engine", ready: true, detail: `Docker ${info.serverVersion}` },
    }),
  ),
);

const behind = (sync: Effect.Success<CaddySync["Service"]["status"]>) => {
  const state = stateOf(sync);
  if (state === "synced") return "";
  const since =
    sync.unreachableSince === null
      ? ""
      : ` since ${DateTime.formatIso(DateTime.makeUnsafe(sync.unreachableSince))}`;
  return `, ${state}${since}${sync.lastError === null ? "" : `: ${sync.lastError.detail}`}`;
};

const counted = (count: number, one: string, many: string) =>
  count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];

const fencedOf = (sync: Effect.Success<CaddySync["Service"]["status"]>) => {
  const waiting = [
    ...counted(sync.fenced.addresses, "address", "addresses"),
    ...counted(sync.fenced.hostnames, "domain", "domains"),
  ];
  if (waiting.length === 0) return "";
  const one = sync.fenced.addresses + sync.fenced.hostnames === 1;
  return `. ${waiting.join(" and ")} can't be reused until the gateway drops ${one ? "its old route" : "their old routes"}`;
};

/**
 * A managed gateway is ready once running with an applied config from this process; subsequent
 * sync failures or lag report as warnings while the last good config continues serving.
 */
export const gatewayVerdict = (
  container: System.GatewayContainer,
  sync: Effect.Success<CaddySync["Service"]["status"]>,
): ReadinessCheck => {
  if (container.state === "unmanaged") {
    return { name: "gateway", ready: true, detail: `No managed gateway${fencedOf(sync)}` };
  }
  if (container.state !== "running") {
    return { name: "gateway", ready: false, detail: `Gateway container is ${container.state}` };
  }
  if (sync.appliedRevision !== null) {
    return {
      name: "gateway",
      ready: true,
      detail: `Serving configuration ${sync.appliedRevision}${behind(sync)}${fencedOf(sync)}`,
    };
  }
  return {
    name: "gateway",
    ready: false,
    detail:
      (sync.lastError === null
        ? "No configuration applied yet"
        : `No configuration applied yet. ${sync.lastError.detail}`) + fencedOf(sync),
  };
};

/**
 * A Node › Health finding while alloco holds off restarting a gateway whose admin socket stays
 * silent: it keeps serving, so readiness holds, but nothing reaches its routes.
 */
export const heldGatewayCheck = (
  container: System.GatewayContainer,
  sync: Effect.Success<CaddySync["Service"]["status"]>,
  observedAt: number,
): ReadonlyArray<Catalog.NodeHealthCheck> => {
  if (container.restartsHeldSince === null) return [];
  const silent =
    sync.unreachableSince === null
      ? ""
      : ` since ${DateTime.formatIso(DateTime.makeUnsafe(sync.unreachableSince))}`;
  return [
    {
      id: "gateway-admin",
      status: "degraded",
      title: "Gateway admin socket",
      found: `The gateway's admin socket has answered nothing${silent}. alloco restarted the gateway ${MAX_ADMIN_RESTARTS} times in a row, then stopped at ${DateTime.formatIso(container.restartsHeldSince)}.`,
      effect:
        "The gateway keeps serving its last configuration, but new domains and route changes wait until it answers.",
      fix: "Check the gateway container's logs (`docker logs` on the container named `alloco.<installation>.gateway`), then select Sync gateway on Node › Health to restart it and try again.",
      ranAt: DateTime.makeUnsafe(observedAt),
    },
  ];
};

/** One look at the gateway's container and sync state, `None` past `CHECK_TIMEOUT`. */
const gatewaySeen = Effect.zip(
  Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.status),
  Effect.flatMap(CaddySync, (caddySync) => caddySync.status),
).pipe(Effect.timeoutOption(CHECK_TIMEOUT));

const gatewayOf = (seen: Effect.Success<typeof gatewaySeen>): ReadinessCheck =>
  Option.match(seen, {
    onNone: () => ({
      name: "gateway",
      ready: false,
      detail: `No response within ${Duration.format(CHECK_TIMEOUT)}`,
    }),
    onSome: ([container, sync]) => gatewayVerdict(container, sync),
  });

const looks = Effect.all([store, engine, gatewaySeen], { concurrency: "unbounded" });

export const check = Effect.map(looks, ([seenStore, seenEngine, seen]) => [
  seenStore,
  seenEngine,
  gatewayOf(seen),
]);

/** Readiness as a Node › Health check, then the gateway findings that do not block it. */
export const healthChecks = (observedAt: number) =>
  Effect.map(looks, ([seenStore, seenEngine, seen]) => [
    asHealthCheck([seenStore, seenEngine, gatewayOf(seen)], observedAt),
    ...Option.match(seen, {
      onNone: () => [],
      onSome: ([container, sync]) => heldGatewayCheck(container, sync, observedAt),
    }),
  ]);

export const isReady = (checks: ReadonlyArray<ReadinessCheck>) =>
  checks.every((entry) => entry.ready);

/** Formats live readiness as a Node Health check (evaluated on read, never cached in SQLite). */
const asHealthCheck = (
  checks: ReadonlyArray<ReadinessCheck>,
  observedAt: number,
): Catalog.NodeHealthCheck => {
  const ready = isReady(checks);
  return {
    id: "readiness",
    status: ready ? "pass" : "degraded",
    title: "Ready to work",
    found: checks.map((check) => `${check.name}: ${check.detail}`).join("; "),
    effect: ready
      ? "Ready for work, installation and updates."
      : "Affected work is blocked. Updates would roll back.",
    fix: ready
      ? null
      : "Check `docker logs alloco` and fix the failing service. Readiness updates automatically.",
    ranAt: DateTime.makeUnsafe(observedAt),
  };
};
