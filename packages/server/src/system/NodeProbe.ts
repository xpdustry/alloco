import { Catalog } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineShape } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { hasPublicIpv6 } from "@alloco/runtime/host/HostResults.ts";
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

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { BuildKit } from "#builds/BuildKit.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import * as GatewayPorts from "#domains/GatewayPorts.ts";
import { DEFAULT_MANAGED_DIR } from "#storage/ManagedFiles.ts";
import { DEFAULT_VOLUMES_DIR } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { EngineAvailability } from "#units/EngineAvailability.ts";
import {
  type Escaped,
  findLost,
  lostVolumesCheck,
  stillRecorded,
  volumeCapsCheck,
} from "#units/LostVolumes.ts";

import * as HealthChecks from "./HealthChecks.ts";
import * as NodeCapabilities from "./NodeCapabilities.ts";
import { HostCommand, NodeSelf } from "./NodeContainer.ts";
import { PROBE_EVERY_MS, unknownBecause } from "./NodeHealth.ts";
import * as OwnedObjects from "./OwnedObjects.ts";
import * as SeccompGuard from "./SeccompGuard.ts";
import * as StorageUses from "./StorageUses.ts";

const findLostOrNone = (engine: EngineShape, readDb: ReadDb["Service"]) =>
  findLost(engine, readDb).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error._tag !== "EngineOffline",
      () => Effect.succeedNone,
    ),
  );

type Check = HealthChecks.Check;
const passes = (check: Check) => check.status === "pass";

const ChecksJson = Catalog.NodeHealthCheck.pipe(Schema.Array, Schema.fromJsonString);

const encodeChecks = Schema.encodeEffect(ChecksJson);

const StoredChecks = Schema.Struct({ health_checks_json: ChecksJson });

export interface Options {
  readonly volumesDir?: string;
  readonly managedDir?: string;
  readonly workerImage?: string | undefined;
  readonly gatewayPorts?: GatewayPorts.GatewayPorts | undefined;
  readonly backupsDir?: string | undefined;
}

const make = Effect.fn("NodeProbe.make")(function* (
  latest: Ref.Ref<NodeCapabilities.Detected>,
  options: Options,
) {
  const host = yield* Host;
  const engine = yield* Engine;
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const gateway = yield* CaddySync;
  const buildKit = yield* BuildKit;
  const quotaGuard = yield* QuotaGuard;
  const phase = yield* EngineAvailability;
  const logger = yield* Logger;
  const pool = yield* AddressPool.AddressPool;
  /** The copies of servers the last probe saw, which are logged once each. */
  let strayIds = new Set<string>();
  const lastEscaped = yield* Ref.make(Option.none<ReadonlyArray<Escaped>>());
  const recovery = yield* Ref.make(Option.none<string>());
  const volumesDir = options.volumesDir ?? DEFAULT_VOLUMES_DIR;
  const managedDir = options.managedDir ?? DEFAULT_MANAGED_DIR;
  const ports = options.gatewayPorts ?? GatewayPorts.DEFAULT;
  const usesOn = yield* StorageUses.make(options.backupsDir);
  const { probe: probeSeccomp } = yield* SeccompGuard.make(options.workerImage);

  const findOwned = OwnedObjects.find.pipe(
    Effect.provideService(Engine, engine),
    Effect.provideService(ReadDb, readDb),
    Effect.tap(({ strays }) =>
      Effect.gen(function* () {
        const before = strayIds;
        strayIds = new Set(Arr.map(strays, ({ copy }) => copy.id));
        for (const { copy } of strays) {
          const { id, labels, name, state } = copy;
          if (before.has(id)) continue;
          const detail = { unitId: labels[Label.unit] ?? null, containerId: id, name, state };
          yield* logger.emit("unit.container.stray", detail, "warn");
        }
      }),
    ),
    Effect.map(({ orphans, strays }) => [
      HealthChecks.orphanedObjects(orphans),
      HealthChecks.strayServers(strays),
    ]),
    Effect.catchIf(
      (error) => error._tag !== "EngineOffline",
      ({ message }) => Effect.succeed([HealthChecks.unlistedObjects(message)]),
    ),
  );

  const probe = Effect.gen(function* () {
    const found = yield* host.probeNode({ volumesDir, gatewayPorts: ports });
    const info = yield* engine.info;
    const builder = yield* buildKit.probe.pipe(
      Effect.catch((error) => Effect.succeed({ usable: false, detail: error.message })),
    );
    const { appliedRevision, failures, lastError } = yield* gateway.status;
    const isServing = appliedRevision !== null && failures === 0 && lastError === null;
    const now = yield* Clock.currentTimeMillis;
    const isReady = Effect.map(phase.current, (current) => current === "ready");
    const inspected = (yield* isReady) ? yield* findLostOrNone(engine, readDb) : Option.none();
    // Recovery may have begun while it looked: what it found then says nothing.
    const lostVolumes = (yield* isReady) ? inspected : Option.none();
    const checked = yield* Ref.get(lastEscaped);
    const escaped = yield* Option.match(checked, {
      onNone: () => Effect.succeedNone,
      onSome: (each) => Effect.asSome(stillRecorded(each, readDb)),
    });
    const { storageHeadroom: room } = found;
    const uses = HealthChecks.bytesToFree(room) === 0 ? undefined : yield* usesOn(room.device);
    const seccomp = yield* probeSeccomp;
    // Only an answer moves the verdict: a probe that could not run keeps the last one.
    if (!found.projectQuota.supported) yield* quotaGuard.settle(false);
    else if (seccomp.outcome !== "inconclusive") {
      yield* quotaGuard.settle(seccomp.outcome === "passed");
    }
    const quotaVerdict = yield* quotaGuard.verdict;
    const nodeSelf = yield* NodeSelf;
    const alloco = yield* HostCommand;
    const lastUpdate = yield* nodeSelf.lastUpdate.pipe(
      Effect.map(Option.map((update) => HealthChecks.lastUpdate(update, alloco))),
      Effect.catch((why) => Effect.succeedSome(HealthChecks.unreadableUpdate(why, alloco))),
    );
    const container = yield* Effect.result(nodeSelf.container);
    const restart = Result.match(container, {
      onFailure: (why) => Option.some(HealthChecks.unreadableRestart(why)),
      onSuccess: Option.map((own) => HealthChecks.automaticRestart(own, alloco)),
    });
    const inMemory = yield* Effect.orElseSucceed(host.inMemory(managedDir), () => null);
    const owned = yield* findOwned;
    const failedRecovery = yield* Ref.get(recovery);
    const checks: ReadonlyArray<Check> = [
      HealthChecks.cgroupV2(found),
      HealthChecks.diskActivity(found),
      HealthChecks.lsm(found, info),
      HealthChecks.projectQuotas(found, quotaVerdict, seccomp),
      HealthChecks.builder(builder),
      HealthChecks.gatewayPorts(found, ports, isServing),
      HealthChecks.hostFirewall(found, info),
      HealthChecks.addressPool(pool, found, engine.installation, alloco),
      HealthChecks.storageHeadroom(found, uses),
      HealthChecks.managedFiles(managedDir, inMemory),
      ...owned,
      lostVolumesCheck(lostVolumes),
      ...Option.toArray(Option.map(escaped, volumeCapsCheck)),
      ...Option.toArray(restart),
      ...Option.toArray(lastUpdate),
      ...Option.toArray(Option.map(failedRecovery, HealthChecks.engineRecovery)),
    ];
    yield* Ref.update(latest, (previous) => ({
      missingControllers: HealthChecks.missingControllers(found.cgroup),
      nodeContainerId: Result.match(container, {
        onFailure: () => previous.nodeContainerId,
        onSuccess: (own) => Option.getOrUndefined(own)?.id,
      }),
      ipv6: hasPublicIpv6(found.ipv6),
    }));
    const ranAt = DateTime.makeUnsafe(now);
    const report: Catalog.NodeHealthReport = {
      checks: Arr.map(
        [...Arr.filter(checks, (check) => !passes(check)), ...Arr.filter(checks, passes)],
        (check) => ({ ...check, ranAt }),
      ),
    };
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

  /** Runs all probes and stores the report: at startup, when the engine is back, and on schedule. */
  const runSystem = Effect.flatMap(probe, ({ report, now }) => store(report, now));

  const stored = readDb
    .read(
      ReadSql.use((sql) =>
        sql`SELECT health_checks_json FROM installation WHERE singleton = 1`.pipe(
          Rows.oneOption(StoredChecks),
        ),
      ),
    )
    .pipe(Effect.orElseSucceed(() => Option.none()));

  /**
   * Says why the engine's recovery failed, or `None` once it finished. A new reason is stored at
   * once, because a pass whose recovery failed runs no checks.
   */
  const recoveryFailure = Effect.fn("NodeProbe.recoveryFailure")(function* (
    reason: Option.Option<string>,
  ) {
    const before = yield* Ref.getAndSet(recovery, reason);
    if (Option.isNone(reason) || Option.getOrNull(before) === reason.value) return;
    const now = yield* Clock.currentTimeMillis;
    const last = yield* stored;
    const kept = Option.match(last, {
      onNone: () => [],
      onSome: ({ health_checks_json }) =>
        Arr.filter(health_checks_json, ({ id }) => id !== "engine-recovery"),
    });
    const failed = {
      ...HealthChecks.engineRecovery(reason.value),
      ranAt: DateTime.makeUnsafe(now),
    };
    yield* store({ checks: [...kept, failed] }, now).pipe(Effect.asVoid);
  });

  /** Marks every stored check `unknown` when the engine stops answering. */
  const engineDown = Effect.fn("NodeProbe.engineDown")(function* (at: number) {
    const checks = yield* stored;
    if (Option.isNone(checks)) return;
    const why = `The engine stopped answering at ${DateTime.formatIso(DateTime.makeUnsafe(at))}.`;
    const unknown = Arr.map(checks.value.health_checks_json, (check) => unknownBecause(check, why));
    yield* store({ checks: unknown }, at).pipe(Effect.asVoid);
  });

  /** Authorizes the caller before probing the engine and the disk. */
  const recheck = (principal: Principal) =>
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

  yield* quotaGuard.probeWith(
    runSystem.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("the seccomp guard probe did not answer", cause),
      ),
    ),
  );
  /** Takes the volumes whose files escape their disk limits, and reports them from now on. */
  const reportEscaped = (escaped: ReadonlyArray<Escaped>) =>
    Ref.set(lastEscaped, Option.some(escaped));

  return { runSystem, engineDown, recheck, recoveryFailure, reportEscaped };
});

export class NodeProbe extends Context.Service<NodeProbe>()("alloco/system/NodeProbe", { make }) {}

export const layer = (options: Options = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const latest = yield* Ref.make<NodeCapabilities.Detected>({
        missingControllers: [],
        ipv6: undefined,
        nodeContainerId: undefined,
      });
      return Layer.merge(
        Layer.effect(NodeProbe, make(latest, options)),
        NodeCapabilities.layer(Ref.get(latest)),
      );
    }),
  );
