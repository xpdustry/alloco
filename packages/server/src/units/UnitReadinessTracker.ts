/**
 * Live node readiness checks for `/v1/ready`, `HEALTHCHECK`, installer/updater, and Node Health:
 * verifies SQLite read/write, containerd, and a running managed gateway with applied config.
 */
import type { Catalog, ReadinessCheck, System } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import { CaddyContainer, MAX_ADMIN_RESTARTS } from "#domains/CaddyContainer.ts";
import { type CaddySync } from "#domains/CaddySync.ts";
import { stateOf } from "#domains/GatewayStatus.ts";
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

/** What the engine's host has to give in all, or none while the engine does not answer in time. */
export const capacity = Effect.flatMap(Engine, (live) => live.info).pipe(
  Effect.map(({ memTotalBytes, ncpu }) => ({ cpuMillis: ncpu * 1000, memoryBytes: memTotalBytes })),
  Effect.timeoutOption(CHECK_TIMEOUT),
  Effect.option,
  Effect.map(Option.flatten),
);

const engine = bounded(
  "engine",
  Effect.flatMap(Engine, (live) => live.info).pipe(
    Effect.match({
      onFailure: failed("engine"),
      onSuccess: (info): ReadinessCheck => ({
        name: "engine",
        ready: true,
        detail: `containerd ${info.serverVersion}`,
      }),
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
 * Whom a check's detail is worded for. Node Health reads all of it as a node admin; `/v1/ready`
 * answers anyone, signed in or not, so it names the state a dependency is in, or a host port that is
 * taken, and never a version, a revision, a count or an error's text.
 */
type Reader = "admin" | "anyone";

const ENGINE_ANSWERS = "containerd answers";

const servingFor = (reader: Reader, sync: Effect.Success<CaddySync["Service"]["status"]>) => {
  if (reader === "admin") {
    return `Serving configuration ${sync.appliedRevision}${behind(sync)}${fencedOf(sync)}`;
  }
  const state = stateOf(sync);
  return state === "synced" ? "Serving configuration" : `Serving configuration, ${state}`;
};

const PORT_TAKEN = /listen (tcp|udp)\d? \S*:(\d+): bind: address already in use/u;

const portTakenIn = (detail: string) => {
  const [, protocol, port] = PORT_TAKEN.exec(detail) ?? [];
  if (protocol === undefined || port === undefined) return undefined;
  const flags = protocol === "tcp" ? "-tanp" : "-uanp";
  return `Port ${port} (${Str.toUpperCase(protocol)}) is used by another process on this host. Find it with \`ss ${flags} 'sport = :${port}'\` and stop it. Alloco keeps trying.`;
};

const unappliedFor = (reader: Reader, sync: Effect.Success<CaddySync["Service"]["status"]>) => {
  const unapplied = "No configuration applied yet";
  if (sync.lastError === null) return unapplied;
  const state = stateOf(sync);
  if (state === "rejected") {
    const taken = portTakenIn(sync.lastError.detail);
    if (taken !== undefined) return `${unapplied}. ${taken}`;
  }
  if (reader === "admin") return `${unapplied}. ${sync.lastError.detail}`;
  return state === "rejected"
    ? `${unapplied}. The gateway refused it. The node's log says why.`
    : `${unapplied} (${state})`;
};

/**
 * A managed gateway is ready once running with an applied config from this process; subsequent
 * sync failures or lag report as warnings while the last good config continues serving.
 */
export const gatewayVerdict = (
  container: System.GatewayContainer,
  sync: Effect.Success<CaddySync["Service"]["status"]>,
  reader: Reader = "admin",
  /** The running gateway is the one this node's spec describes, not an older one still serving. */
  current = true,
): ReadinessCheck => {
  const fenced = reader === "admin" ? fencedOf(sync) : "";
  if (container.state === "unmanaged") {
    return { name: "gateway", ready: true, detail: `No managed gateway${fenced}` };
  }
  if (container.state !== "running") {
    return { name: "gateway", ready: false, detail: `Gateway container is ${container.state}` };
  }
  // An older gateway answers the same admin socket, so it takes the config: it is not this node's.
  if (!current) {
    return {
      name: "gateway",
      ready: false,
      detail: "An older gateway container still serves; alloco is replacing it",
    };
  }
  if (sync.appliedRevision !== null) {
    return { name: "gateway", ready: true, detail: servingFor(reader, sync) };
  }
  return { name: "gateway", ready: false, detail: unappliedFor(reader, sync) + fenced };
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
      ? "does not answer"
      : `stopped answering at ${DateTime.formatIso(DateTime.makeUnsafe(sync.unreachableSince))}`;
  return [
    {
      id: "gateway-admin",
      status: "degraded",
      title: "The gateway does not answer",
      found: `The gateway's admin socket ${silent}. Alloco restarted the gateway ${MAX_ADMIN_RESTARTS} times in a row, then stopped at ${DateTime.formatIso(container.restartsHeldSince)}.`,
      effect:
        "The gateway keeps serving its last configuration, but new domains and route changes wait until it answers.",
      fix: [
        {
          text: "Read the gateway's log on the host, then sync the gateway to restart it and try again.",
        },
      ],
      ranAt: DateTime.makeUnsafe(observedAt),
    },
  ];
};

/**
 * One consistent look at the gateway's container, spec match and sync state, `None` past
 * `CHECK_TIMEOUT`. Derived from one inspection so a replacement mid-check cannot mix snapshots.
 */
const gatewaySeen = Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.observe).pipe(
  Effect.timeoutOption(CHECK_TIMEOUT),
);

const gatewayOf = (seen: Effect.Success<typeof gatewaySeen>, reader: Reader): ReadinessCheck =>
  Option.match(seen, {
    onNone: () => ({
      name: "gateway",
      ready: false,
      detail: `No response within ${Duration.format(CHECK_TIMEOUT)}`,
    }),
    onSome: ({ container, sync, current }) => gatewayVerdict(container, sync, reader, current),
  });

const looks = Effect.all([store, engine, gatewaySeen], { concurrency: "unbounded" });

/** Readiness as `/v1/ready` tells it to anyone who asks. */
export const check = Effect.map(looks, ([seenStore, seenEngine, seen]) => [
  seenStore,
  seenEngine.ready ? { ...seenEngine, detail: ENGINE_ANSWERS } : seenEngine,
  gatewayOf(seen, "anyone"),
]);

/** Readiness as a Node › Health check, then the gateway findings that do not block it. */
export const healthChecks = (observedAt: number) =>
  Effect.map(looks, ([seenStore, seenEngine, seen]) => [
    asHealthCheck([seenStore, seenEngine, gatewayOf(seen, "admin")], observedAt),
    ...Option.match(seen, {
      onNone: () => [],
      onSome: ({ container, sync }) => heldGatewayCheck(container, sync, observedAt),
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
    title: ready ? "Ready to work" : "Alloco is not ready to work",
    found: checks.map((check) => `${check.name}: ${check.detail}`).join("; "),
    effect: ready
      ? "Ready for work, installation and updates."
      : "Affected work is blocked. Updates would roll back.",
    fix: ready
      ? null
      : [
          {
            text: "Read Alloco's log under Node › Logs and fix the failing service. This check updates on its own.",
          },
        ],
    ranAt: DateTime.makeUnsafe(observedAt),
  };
};
