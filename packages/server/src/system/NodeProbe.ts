import { Catalog } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineError, EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import type {
  ContainerSummary,
  EngineInfo,
  EngineShape,
} from "@alloco/runtime/engine/EngineTypes.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { hasPublicIpv6, type NodeProbe as HostProbe } from "@alloco/runtime/host/HostResults.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { Authorizer, type RunFailure } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { BuildKit, type Probe } from "#builds/BuildKit.ts";
import * as BuildObjects from "#builds/BuildObjects.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import * as GatewayPorts from "#domains/GatewayPorts.ts";
import type { OverlayStatus } from "#domains/GatewayStatus.ts";
import { DEFAULT_MANAGED_DIR } from "#storage/ManagedFiles.ts";
import { DEFAULT_VOLUMES_DIR } from "#storage/VolumeRows.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { EnginePhase } from "#units/EnginePhase.ts";
import { ImageCollector, type ImageSpace, imageSpaceCheck } from "#units/ImageCollector.ts";
import {
  type Escaped,
  findLost,
  lostVolumesCheck,
  stillRecorded,
  volumeCapsCheck,
} from "#units/LostVolumes.ts";

import { type OrganisationBudgets, organisationBudgets, readBudgets } from "./BudgetChecks.ts";
import { builderCheck } from "./EngineChecks.ts";
import {
  type ForeignGateway,
  gatewayPorts,
  gatewayOverlay,
  makeGatewayChecks,
} from "./GatewayChecks.ts";
import {
  type Check,
  type StorageUses as Uses,
  bytesToFree,
  cgroupV2,
  cgroupIo,
  hostFirewall,
  lsm,
  projectQuotas,
  addressPool,
  managedFiles,
  storageHeadroom,
} from "./HostChecks.ts";
import { HostCommand, lastUpdateCheck, NodeSelf, restartPolicyCheck } from "./NodeContainer.ts";
import { PROBE_EVERY_MS, unknownBecause } from "./NodeHealth.ts";
import { type Claimed, orphanedObjects, strayServers, makeOwnedObjects } from "./OwnedObjects.ts";
import { type SeccompGuardVerdict, seccomp, makeSeccompGuard } from "./SeccompGuard.ts";
import * as StorageUses from "./StorageUses.ts";

interface Capabilities {
  readonly cgroup: {
    readonly cpu: boolean;
    readonly memory: boolean;
    readonly pids: boolean;
    readonly io: boolean;
  };
  readonly projectQuotas: boolean;
  /** Resolved by the restart policy check on installed nodes. */
  readonly nodeContainerId: string | undefined;
  readonly ipv6: boolean;
}

type ProbeFailure = EngineOffline | EngineError;

interface Shape {
  /** Runs all probes and persists the health report (called on startup, engine-back, and schedule). */
  readonly runSystem: Effect.Effect<Catalog.NodeHealthReport, ProbeFailure | CommitFailure>;
  /** Marks all stored health verdicts `unknown` when the engine stops answering. */
  readonly engineDown: (at: number) => Effect.Effect<void, CommitFailure>;
  /**
   * Re-runs probes on demand (`Check again` in Node Health). Nothing is probed for a caller who
   * is refused.
   */
  readonly recheck: (
    principal: Principal,
  ) => Effect.Effect<Catalog.NodeHealthReport, RunFailure | ProbeFailure>;
  /**
   * Records why the engine's recovery failed, or `None` once it finished. A new reason is stored at
   * once, because a pass whose recovery failed runs no health checks.
   */
  readonly recoveryFailure: (reason: Option.Option<string>) => Effect.Effect<void, CommitFailure>;
  /** Takes the volumes whose files escape their disk limits, and reports them from now on. */
  readonly reportEscaped: (escaped: ReadonlyArray<Escaped>) => Effect.Effect<void>;
  /** Latest detected capabilities, or `None` before the first probe completes. */
  readonly capabilities: Effect.Effect<Option.Option<Capabilities>>;
}

export class NodeProbe extends Context.Service<NodeProbe, Shape>()("alloco/system/NodeProbe") {}

const recoveryCheck = (reason: string): Check => ({
  id: "engine-recovery",
  title: "Servers wait for the container engine",
  status: "degraded",
  found: `Alloco could not record its volumes again after the engine came back: ${reason}`,
  effect: "Servers do not start, and changes that need the engine are refused, until it does.",
  fix: [
    {
      text: "Alloco tries again every few seconds. If this stays, check that containerd answers and that the volumes directory is readable.",
    },
  ],
});

const findLostOrNone = (engine: EngineShape, readDb: ReadDb["Service"]) =>
  findLost(engine, readDb).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error._tag !== "EngineOffline",
      () => Effect.succeedNone,
    ),
  );

interface Found {
  readonly probe: HostProbe;
  readonly ports: GatewayPorts.GatewayPorts;
  readonly builder: Probe;
  readonly info: EngineInfo;
  readonly seccompGuard: SeccompGuardVerdict;
  readonly quotaVerdict: Option.Option<boolean>;
  readonly serving: boolean;
  readonly foreignGateways: ReadonlyArray<ForeignGateway> | null;
  readonly overlay: OverlayStatus;
  readonly pool: AddressPool.Pool;
  readonly projectSubnets: ReadonlyArray<string>;
  readonly buildsBridge: string;
  readonly budgets: OrganisationBudgets;
  readonly orphans: Option.Option<ReadonlyArray<Pick<Claimed, "type" | "name">>>;
  readonly imageSpace: ImageSpace;
  readonly strays: Option.Option<ReadonlyArray<ContainerSummary>>;
  readonly lostVolumes: Effect.Success<ReturnType<typeof findLostOrNone>>;
  readonly escaped: Option.Option<ReadonlyArray<Escaped>>;
  readonly uses: Uses | undefined;
  readonly self: ReadonlyArray<Check>;
  readonly alloco: string;
}

const checksOf = (
  {
    probe,
    ports,
    builder,
    info,
    seccompGuard,
    quotaVerdict,
    serving,
    foreignGateways,
    overlay,
    pool,
    projectSubnets,
    buildsBridge,
    budgets,
    orphans,
    imageSpace,
    strays,
    lostVolumes,
    escaped,
    uses,
    self,
    alloco,
  }: Found,
  ranAt: DateTime.Utc,
): ReadonlyArray<Catalog.NodeHealthCheck> => {
  const checks = [
    cgroupV2(probe),
    cgroupIo(probe),
    lsm(probe, info),
    seccomp(seccompGuard, quotaVerdict, probe.projectQuota.supported),
    projectQuotas(probe, quotaVerdict),
    builderCheck(builder),
    gatewayPorts(probe, ports, serving, foreignGateways),
    gatewayOverlay(overlay),
    hostFirewall(info),
    addressPool(pool, probe.routes, { projectSubnets, buildsBridge }, alloco),
    storageHeadroom(probe, uses),
    organisationBudgets(budgets, {
      cpuMillis: info.ncpu * 1000,
      memoryBytes: info.memTotalBytes,
      diskBytes: probe.storageHeadroom.totalBytes,
    }),
    orphanedObjects(orphans),
    imageSpaceCheck(imageSpace),
    strayServers(strays),
    lostVolumesCheck(lostVolumes),
    ...Option.toArray(Option.map(escaped, volumeCapsCheck)),
    ...self,
  ];
  const passes = (check: Check) => check.status === "pass";
  return Arr.map(
    [...Arr.filter(checks, (check) => !passes(check)), ...Arr.filter(checks, passes)],
    (check) => ({ ...check, ranAt }),
  );
};

const ChecksJson = Catalog.NodeHealthCheck.pipe(Schema.Array, Schema.fromJsonString);

const encodeChecks = Schema.encodeEffect(ChecksJson);

const StoredChecks = Schema.Struct({ health_checks_json: ChecksJson });

export interface Options {
  readonly volumesDir?: string;
  /** Where managed files outside volumes are rendered (`ManagedFiles.Options.managedDir`). */
  readonly managedDir?: string;
  readonly workerImage?: string | undefined;
  readonly gatewayPorts?: GatewayPorts.GatewayPorts | undefined;
  readonly backupsDir?: string | undefined;
}

const make = Effect.fn("NodeProbe.make")(function* (options: Options = {}) {
  const host = yield* Host;
  const engine = yield* Engine;
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const gateway = yield* CaddySync;
  const buildKit = yield* BuildKit;
  const quotaGuard = yield* QuotaGuard;
  const images = yield* ImageCollector;
  const phase = yield* EnginePhase;
  const pool = yield* AddressPool.AddressPool;
  const { findOrphans } = yield* makeOwnedObjects;
  const { findForeignGateways } = yield* makeGatewayChecks;
  const latest = yield* Ref.make(Option.none<Capabilities>());
  const lastEscaped = yield* Ref.make(Option.none<ReadonlyArray<Escaped>>());
  const recovery = yield* Ref.make(Option.none<string>());
  const volumesDir = options.volumesDir ?? DEFAULT_VOLUMES_DIR;
  const managedDir = options.managedDir ?? DEFAULT_MANAGED_DIR;
  const workerImage = options.workerImage;
  const ports = options.gatewayPorts ?? GatewayPorts.DEFAULT;
  const usesOn = yield* StorageUses.make(options.backupsDir);
  const { runWorkerProbe } = yield* makeSeccompGuard({ workerImage });

  const probe = Effect.gen(function* () {
    const found = yield* host.probeNode({ volumesDir, gatewayPorts: ports });
    const info = yield* engine.info;
    const builder = yield* buildKit.probe.pipe(
      Effect.catch((error) => Effect.succeed({ usable: false, detail: error.message })),
    );
    const { appliedRevision, failures, lastError, overlay } = yield* gateway.status;
    const serving = appliedRevision !== null && failures === 0 && lastError === null;
    const foreignGateways = yield* findForeignGateways(ports, lastError);
    const now = yield* Clock.currentTimeMillis;
    const budgets = yield* readDb.read(readBudgets);
    const projectSubnets = yield* readDb.read(AddressPool.projectSubnets);
    const { orphans, strays } = yield* findOrphans;
    const imageSpace = yield* images.space;
    const ready = Effect.map(phase.current, (now) => now === "ready");
    const inspected = (yield* ready) ? yield* findLostOrNone(engine, readDb) : Option.none();
    const lostVolumes = (yield* ready) ? inspected : Option.none();
    const checked = yield* Ref.get(lastEscaped);
    const escaped = yield* Option.match(checked, {
      onNone: () => Effect.succeedNone,
      onSome: (found) => Effect.asSome(stillRecorded(found, readDb)),
    });
    const { storageHeadroom: room } = found;
    const uses = bytesToFree(room) === 0 ? undefined : yield* usesOn(room.device);
    const seccompGuard = yield* runWorkerProbe(now);
    // Only an answer moves the verdict: a probe that could not run keeps the last one.
    if (!found.projectQuota.supported) yield* quotaGuard.settle(false);
    else if (seccompGuard.outcome !== "inconclusive") {
      yield* quotaGuard.settle(seccompGuard.outcome === "passed");
    }
    const quotaVerdict = yield* quotaGuard.verdict;
    const nodeSelf = yield* NodeSelf;
    const alloco = yield* HostCommand;
    const container = yield* Effect.result(nodeSelf.container);
    const lastUpdate = yield* Effect.result(nodeSelf.lastUpdate);
    const managedInMemory = yield* Effect.result(host.inMemory(managedDir));
    const failedRecovery = yield* Ref.get(recovery);
    const self = [
      ...Arr.getSomes([restartPolicyCheck(container, alloco), lastUpdateCheck(lastUpdate, alloco)]),
      managedFiles(managedDir, managedInMemory),
      ...Option.toArray(Option.map(failedRecovery, recoveryCheck)),
    ];
    const checks = checksOf(
      {
        probe: found,
        ports,
        builder,
        info,
        seccompGuard,
        quotaVerdict,
        serving,
        foreignGateways,
        overlay,
        pool,
        projectSubnets,
        buildsBridge: BuildObjects.bridgeName(engine.installation),
        budgets,
        orphans,
        imageSpace,
        strays,
        lostVolumes,
        escaped,
        uses,
        self,
        alloco,
      },
      DateTime.makeUnsafe(now),
    );
    // A failed inspect doesn't mean the node went away. Keep sampling its known cgroup.
    yield* Ref.update(latest, (previous) =>
      Option.some({
        cgroup:
          found.cgroup.version === "2"
            ? found.cgroup
            : { cpu: false, memory: false, pids: false, io: false },
        projectQuotas: Option.getOrElse(quotaVerdict, () => false),
        nodeContainerId: Result.isSuccess(container)
          ? Option.getOrUndefined(container.success)?.id
          : Option.getOrUndefined(previous)?.nodeContainerId,
        ipv6: hasPublicIpv6(found.ipv6),
      }),
    );
    const report: Catalog.NodeHealthReport = { checks };
    return { report, now };
  });

  const save = (report: Catalog.NodeHealthReport, now: number, announce: boolean) =>
    Effect.flatMap(Effect.orDie(encodeChecks(report.checks)), (json) =>
      WriteSql.use((sql) =>
        Effect.as(sql`UPDATE installation SET health_checks_json = ${json} WHERE singleton = 1`, {
          result: report,
          events: announce
            ? [
                resourceChanged({
                  scope: "node",
                  resourceId: null,
                  revision: null,
                  kind: "node_health",
                  now,
                }),
              ]
            : [],
        }),
      ),
    );

  const seenOf = (report: Catalog.NodeHealthReport): ReadonlyArray<Check> =>
    // Sizes move with every write: only the build cache and what the text rounds the others to count.
    Arr.map(report.checks, (check) => ({
      ...Struct.omit(check, ["ranAt", "storage"]),
      buildCache: check.storage?.buildCacheBytes ?? 0,
    }));

  const announced = yield* Ref.make(
    Option.none<{ readonly seen: ReadonlyArray<Check>; readonly at: number }>(),
  );

  const remember = (report: Catalog.NodeHealthReport, now: number) =>
    Ref.set(announced, Option.some({ seen: seenOf(report), at: now }));

  /**
   * Announces a report only when a reader would see a change, or once per regular probe so the
   * time each check last ran stays close.
   */
  const store = Effect.fn("NodeProbe.store")(function* (
    report: Catalog.NodeHealthReport,
    now: number,
  ) {
    const last = yield* Ref.get(announced);
    const announce = !Option.exists(
      last,
      ({ seen, at }) => Equal.equals(seen, seenOf(report)) && now - at < PROBE_EVERY_MS,
    );
    const saved = yield* authorizer.runSystem(
      "node health checks",
      "node.settings.update",
      {},
      () => save(report, now, announce),
    );
    if (announce) yield* remember(report, now);
    return saved;
  });

  const runSystem: Shape["runSystem"] = Effect.flatMap(probe, ({ report, now }) =>
    store(report, now),
  );

  const stored = readDb
    .read(
      ReadSql.use((sql) =>
        sql`SELECT health_checks_json FROM installation WHERE singleton = 1`.pipe(
          Rows.oneOption(StoredChecks),
        ),
      ),
    )
    .pipe(Effect.orElseSucceed(() => Option.none()));

  const recoveryFailure: Shape["recoveryFailure"] = Effect.fn("NodeProbe.recoveryFailure")(
    function* (reason) {
      const before = yield* Ref.getAndSet(recovery, reason);
      if (Option.isNone(reason) || Option.getOrNull(before) === reason.value) return;
      const now = yield* Clock.currentTimeMillis;
      const last = yield* stored;
      const kept = Option.match(last, {
        onNone: () => [],
        onSome: ({ health_checks_json }) =>
          Arr.filter(health_checks_json, ({ id }) => id !== "engine-recovery"),
      });
      const failed = { ...recoveryCheck(reason.value), ranAt: DateTime.makeUnsafe(now) };
      yield* store({ checks: [...kept, failed] }, now).pipe(Effect.asVoid);
    },
  );

  const engineDown: Shape["engineDown"] = Effect.fn("NodeProbe.engineDown")(function* (at) {
    const checks = yield* stored;
    if (Option.isNone(checks)) return;
    const why = `The engine stopped answering at ${DateTime.formatIso(DateTime.makeUnsafe(at))}.`;
    const unknown = Arr.map(checks.value.health_checks_json, (check) => unknownBecause(check, why));
    yield* store({ checks: unknown }, at).pipe(Effect.asVoid);
  });

  /** Authorizes the caller before probing the engine and the disk. */
  const recheck: Shape["recheck"] = (principal) =>
    authorizer
      .authorize(principal, "node.settings.update", {})
      .pipe(
        Effect.flatMap((proof) =>
          Effect.flatMap(probe, ({ report, now }) =>
            authorizer
              .record(proof, () => save(report, now, true))
              .pipe(Effect.tap(() => remember(report, now))),
          ),
        ),
      );

  // Wire on-demand probing so volume preparation waits for a real verdict instead of guessing.
  yield* quotaGuard.probeWith(
    runSystem.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("the seccomp guard probe did not answer", cause),
      ),
    ),
  );
  return NodeProbe.of({
    runSystem,
    engineDown,
    recheck,
    recoveryFailure,
    reportEscaped: (escaped) => Ref.set(lastEscaped, Option.some(escaped)),
    capabilities: Ref.get(latest),
  });
});

export const layer = (options?: Options) => Layer.effect(NodeProbe, make(options));
