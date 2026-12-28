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
import { CaddySync } from "#domains/CaddySync.ts";
import { CrowdSec } from "#domains/CrowdSec.ts";
import { stateOf } from "#domains/GatewayStatus.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as ReadDb from "#store/ReadDb.ts";
import * as HealthChecks from "#system/HealthChecks.ts";

const CHECK_TIMEOUT = Duration.seconds(2);
const SILENT = `No response within ${Duration.format(CHECK_TIMEOUT)}`;

type Sync = Effect.Success<CaddySync["Service"]["status"]>;

/** Runs a check for its detail: ready with what it succeeds with, not with what it fails with. */
const checked = <R>(
  name: ReadinessCheck["name"],
  check: Effect.Effect<string, { readonly message: string }, R>,
) =>
  check.pipe(
    Effect.match({
      onSuccess: (detail): ReadinessCheck => ({ name, ready: true, detail }),
      onFailure: ({ message }): ReadinessCheck => ({ name, ready: false, detail: message }),
    }),
    Effect.timeoutOrElse({
      duration: CHECK_TIMEOUT,
      orElse: () => Effect.succeed<ReadinessCheck>({ name, ready: false, detail: SILENT }),
    }),
  );

const store = checked(
  "store",
  Effect.gen(function* () {
    yield* ReadDb.installationId;
    const why = yield* Effect.flatMap(CommitCoordinator, (commits) => commits.refusing);
    if (Option.isNone(why)) return "Database readable";
    return yield* Effect.fail({ message: `Database refuses writes: ${why.value}` });
  }),
);

/** What the engine's host has to give in all, or none while the engine does not answer in time. */
export const capacity = Effect.flatMap(Engine, (live) => live.info).pipe(
  Effect.map(({ memTotalBytes, ncpu }) => ({ cpuMillis: ncpu * 1000, memoryBytes: memTotalBytes })),
  Effect.timeoutOption(CHECK_TIMEOUT),
  Effect.option,
  Effect.map(Option.flatten),
);

const engine = checked(
  "engine",
  Effect.flatMap(Engine, (live) => live.info).pipe(
    Effect.map(({ serverVersion }) => `containerd ${serverVersion}`),
  ),
);

const behind = (sync: Sync) => {
  const state = stateOf(sync);
  if (state === "synced") return "";
  const { unreachableSince, lastError } = sync;
  const since =
    unreachableSince === null
      ? ""
      : ` since ${DateTime.formatIso(DateTime.makeUnsafe(unreachableSince))}`;
  return `, ${state}${since}${lastError === null ? "" : `: ${lastError.detail}`}`;
};

const counted = (count: number, one: string, many: string) =>
  count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];

const fencedOf = ({ fenced: { addresses, hostnames } }: Sync) => {
  if (addresses + hostnames === 0) return "";
  const waiting = [
    ...counted(addresses, "address", "addresses"),
    ...counted(hostnames, "domain", "domains"),
  ];
  const routes = addresses + hostnames === 1 ? "its old route" : "their old routes";
  return `. ${waiting.join(" and ")} can't be reused until the gateway drops ${routes}`;
};

/**
 * Whom a check's detail is worded for. Node Health reads all of it as a node admin; `/v1/ready`
 * answers anyone, signed in or not, so it names the state a dependency is in, or a host port that is
 * taken, and never a version, a revision, a count or an error's text.
 */
type Reader = "admin" | "anyone";

const ENGINE_ANSWERS = "containerd answers";

const servingFor = (reader: Reader, sync: Sync) => {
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

const unappliedFor = (reader: Reader, sync: Sync) => {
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
  sync: Sync,
  reader: Reader = "admin",
  /** The running gateway is the one this node's spec describes, not an older one still serving. */
  current = true,
): ReadinessCheck => {
  const gateway = (ready: boolean, detail: string): ReadinessCheck => ({
    name: "gateway",
    ready,
    detail,
  });
  const fenced = reader === "admin" ? fencedOf(sync) : "";
  if (container.state === "unmanaged") return gateway(true, `No managed gateway${fenced}`);
  if (container.state !== "running") {
    return gateway(false, `Gateway container is ${container.state}`);
  }
  // An older gateway answers the same admin socket, so it takes the config: it is not this node's.
  if (!current) {
    return gateway(false, "An older gateway container still serves; alloco is replacing it");
  }
  return sync.appliedRevision === null
    ? gateway(false, unappliedFor(reader, sync) + fenced)
    : gateway(true, servingFor(reader, sync));
};

/**
 * A Node › Health finding while alloco holds off restarting a gateway whose admin socket stays
 * silent: it keeps serving, so readiness holds, but nothing reaches its routes.
 */
const heldGatewayCheck = (
  container: System.GatewayContainer,
  sync: Sync,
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
      detail: SILENT,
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

const crowdsecCheck = Effect.gen(function* () {
  const gateway = yield* Effect.flatMap(CaddySync, (sync) => sync.status);
  const { state } = yield* CrowdSec;
  const seen = yield* state(gateway);
  return HealthChecks.crowdsec(seen);
});

/** Readiness as a Node › Health check, then the gateway findings that do not block it, CrowdSec's last. */
export const healthChecks = (observedAt: number) =>
  Effect.zipWith(
    looks,
    crowdsecCheck,
    ([seenStore, seenEngine, seen], crowdsec) => [
      asHealthCheck([seenStore, seenEngine, gatewayOf(seen, "admin")], observedAt),
      ...Option.match(seen, {
        onNone: () => [],
        onSome: ({ container, sync }) => heldGatewayCheck(container, sync, observedAt),
      }),
      { ...crowdsec, ranAt: DateTime.makeUnsafe(observedAt) },
    ],
    { concurrent: true },
  );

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
            text: "Read Alloco's log and fix the failing service. This check updates on its own.",
          },
        ],
    ranAt: DateTime.makeUnsafe(observedAt),
  };
};
