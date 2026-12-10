/**
 * Executes `docker start` for a unit: runs preflight checks, reconciles or reuses the container,
 * renders managed files and key patches under volume start locks, attaches the console, and reads
 * back Docker's `StartedAt`. The caller records the resulting run.
 */
import { Ids } from "@alloco/contract";
import { CpuSet } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";

import * as HostPorts from "#catalog/HostPorts.ts";
import { HostCores, missingPins } from "#catalog/NodeCores.ts";
import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import { Engine } from "#engine/Engine.ts";
import { EngineNotFound, EngineOffline } from "#engine/Errors.ts";
import { ContainerId, type ContainerInspect } from "#engine/Objects.ts";
import { Host } from "#host/Host.ts";
import { inodeCapOf } from "#host/ProjectQuota.ts";
import { VolumeStartLocks } from "#locks/VolumeStartLocks.ts";
import { Logger } from "#observability/Logger.ts";
import { KeyPatches } from "#storage/KeyPatches.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import type { TemplateInputs } from "#storage/TemplateSources.ts";
import { Volumes } from "#storage/Volumes.ts";
import { Conflict } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";

import * as ContainerSpec from "../ContainerSpec.ts";
import * as EngineTime from "../EngineTime.ts";
import { DiskLimitExceeded, PinsUnavailable } from "../Errors.ts";
import { NodeProbe } from "../NodeProbe.ts";
import * as StartContainer from "../StartContainer.ts";
import * as ReconcileRows from "./ReconcileRows.ts";

const CONSOLE_ATTACH_TIMEOUT = Duration.seconds(10);
const DOCKER_START_TIMEOUT = Duration.seconds(60);

const symlinkRefused = (error: { readonly path: string }) =>
  Conflict.make({
    code: "start_safety_failed",
    detail: `${error.path} is a symlink: alloco refuses to follow it.`,
  });

const quotaFailed = (error: { readonly errno: string }) =>
  Conflict.make({
    code: "unit_not_startable",
    detail: `The host refused to read or set a volume's disk quota (${error.errno}).`,
  });

const landSafety = {
  FilesPathRefused: (error: { readonly message: string }) =>
    Conflict.make({ code: "start_safety_failed", detail: `Managed file ${error.message}.` }),
  FilesOverDiskLimit: (error: { readonly volumeId: string }) =>
    Conflict.make({
      code: "start_safety_failed",
      detail: `Managed files don't fit in volume ${error.volumeId}. Raise its cap or free up space.`,
    }),
  NotFound: (error: { readonly resource: string }) =>
    Conflict.make({ code: "start_safety_failed", detail: `Volume ${error.resource} is gone.` }),
  QuotaError: quotaFailed,
  SymlinkRefused: symlinkRefused,
};

const sourceSafety = {
  NotFound: (error: { readonly resource: string }) =>
    Conflict.make({
      code: "start_safety_failed",
      detail: `The managed file source ${error.resource} is missing.`,
    }),
  SymlinkRefused: symlinkRefused,
};

type Launched =
  | {
      readonly _tag: "started";
      readonly containerId: string;
      readonly generation: number;
      readonly engineStartedAt: bigint;
      /** Cgroup `oom_kill` baseline sampled immediately after start for later OOM detection. */
      readonly oomBaseline: number | null;
    }
  | { readonly _tag: "alreadyRunning"; readonly containerId: string };

interface StartRequest {
  /** True on a crash restart to reuse the existing container and files without re-rendering. */
  readonly reuse: boolean;
  /** Calling operation ID so its own volume locks do not block the start. */
  readonly operationId: Ids.OperationId | null;
  readonly generation: number;
  /** Toggles in-flight start status around `docker start`. */
  readonly starting: (on: boolean) => Effect.Effect<void>;
}

export interface Options {
  readonly cgroupRoot?: string;
  readonly usernsRemapOffset?: number;
}

const ranSince = (before: ContainerInspect, after: ContainerInspect) =>
  after.state.startedAt !== before.state.startedAt &&
  EngineTime.nanos(after.state.startedAt) !== null;

const PORT_LIST = new Intl.ListFormat("en", { type: "conjunction" });

export const make = Effect.fn("StartUnit.make")(function* (options: Options = {}) {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const host = yield* Host;
  const logger = yield* Logger;
  const locks = yield* VolumeStartLocks;
  const probe = yield* NodeProbe;
  const managed = yield* ManagedFiles;
  const keyPatches = yield* KeyPatches;
  const consoles = yield* ConsoleBroker;
  const volumes = yield* Volumes;
  const hostPorts = yield* HostPorts.HostPorts;
  const hostCores = yield* HostCores;
  const container = yield* StartContainer.make(options.usernsRemapOffset ?? 0);
  const cgroupRoot = options.cgroupRoot ?? "/sys/fs/cgroup";

  /**
   * Refuses a start whose published ports a process outside alloco holds. Catalog edits let a
   * stopped server stage such a port; only its own running container may hold one at start.
   */
  const refuseHeldPorts = Effect.fn("StartUnit.refuseHeldPorts")(function* (unitId: Ids.UnitId) {
    const published = yield* readDb.read(ReconcileRows.publishedPorts(unitId));
    if (published.length === 0) return;
    const inUse = yield* hostPorts.inUse;
    const held = Arr.filter(published, (port) =>
      HostPorts.holds(inUse, port.protocol, port.host_port),
    );
    if (held.length === 0) return;
    const unit = yield* readDb.read(ReconcileRows.readUnit(unitId));
    const own = Option.getOrNull(Option.map(unit, (row) => row.facts.appliedContainerId));
    const recorded = yield* container
      .inspectRecorded(own)
      .pipe(Effect.orElseSucceed(() => Option.none<ContainerInspect>()));
    const running = Option.exists(recorded, (found) => found.state.running);
    if (running) return;
    const named = PORT_LIST.format(Arr.map(held, (port) => `${port.host_port}/${port.protocol}`));
    const subject = held.length === 1 ? `Port ${named} is` : `Ports ${named} are`;
    return yield* Conflict.make({
      code: "port_unavailable",
      detail: `${subject} in use by a process outside alloco. Stop it, or publish the server on another port, then start it.`,
    });
  });

  const unreadCores = yield* Ref.make(false);

  /**
   * Refuses a start pinned to cores the node no longer offers, as after a VM shrank. When the
   * node's cores cannot be read, a core it lacks cannot be told from a failed read: Docker decides.
   */
  const refuseMissingPins = Effect.fn("StartUnit.refuseMissingPins")(function* (
    unitId: Ids.UnitId,
  ) {
    const unit = yield* readDb.read(ReconcileRows.readUnit(unitId));
    const pins = Option.getOrNull(Option.map(unit, (row) => row.cpuPins));
    if (pins === null) return;
    const { cores: usable, fresh } = yield* hostCores.usable;
    if (!fresh) {
      if (!(yield* Ref.getAndSet(unreadCores, true))) {
        yield* logger.emit("node.cores.unread", { unitId, pins: CpuSet.format(pins) }, "warn");
      }
      return;
    }
    yield* Ref.set(unreadCores, false);
    const missing = missingPins(pins, { usable });
    if (missing.length === 0) return;
    return yield* PinsUnavailable.make({ unitId, missing, usable });
  });

  const preflight = Effect.fn("StartUnit.preflight")(function* (unitId: Ids.UnitId) {
    yield* refuseMissingPins(unitId);
    const capabilities = yield* probe.capabilities;
    if (Option.isSome(capabilities)) {
      const { cgroup } = capabilities.value;
      const missing = Arr.filter(
        [
          ["cpu", cgroup.cpu],
          ["memory", cgroup.memory],
          ["pids", cgroup.pids],
        ] as const,
        ([, present]) => !present,
      );
      if (missing.length > 0) {
        return yield* Conflict.make({
          code: "unit_not_startable",
          detail: `This node has no ${Arr.join(
            Arr.map(missing, ([name]) => name),
            ", ",
          )} cgroup controller: the server's limits could not be enforced.`,
        });
      }
    }
    const over = yield* volumes.overCapVolumes(unitId).pipe(
      Effect.catchTags({
        NotFound: () => Effect.succeed([]),
        QuotaError: quotaFailed,
      }),
    );
    yield* refuseHeldPorts(unitId);
    const soft = Arr.filter(over, (usage) => usage.source === "walk");
    if (soft.length > 0) {
      return yield* DiskLimitExceeded.make({
        unitId,
        volumes: Arr.map(soft, (usage) => ({
          volumeId: usage.volumeId,
          name: usage.name,
          bytesUsed: usage.bytesUsed,
          capBytes: usage.capBytes,
          inodesUsed: usage.inodesUsed,
          inodesCap: inodeCapOf(usage.capBytes),
        })),
      });
    }
  });

  const ensureNetwork = Effect.fn("StartUnit.ensureNetwork")(function* (unitId: Ids.UnitId) {
    const unit = yield* readDb.read(ReconcileRows.readUnit(unitId));
    if (Option.isNone(unit)) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: "The server no longer exists.",
      });
    }
    yield* container.ensureNetwork(unit.value);
  });

  const logPatches = Effect.fn("StartUnit.logPatches")(function* (
    unitId: Ids.UnitId,
    templates: TemplateInputs,
  ) {
    // Key patches never block a start, so downgrade even store errors to a warning.
    const report = yield* Effect.option(keyPatches.apply(unitId, templates));
    if (Option.isNone(report)) {
      return yield* logger.emit(
        "unit.keys.warning",
        {
          unitId,
          target: null,
          key: null,
          reason: "not applied",
        },
        "warn",
      );
    }
    for (const file of report.value.files) {
      yield* logger.emit(
        "unit.keys.applied",
        {
          unitId,
          target: file.target,
          keys: Arr.join(file.applied, ","),
          written: file.written,
        },
        "debug",
      );
    }
    for (const warning of report.value.warnings) {
      yield* logger.emit(
        "unit.keys.warning",
        {
          unitId,
          target: warning.target,
          key: warning.key,
          reason: warning.reason,
        },
        "warn",
      );
    }
  });

  const prepareFiles = Effect.fn("StartUnit.prepareFiles")(function* (
    unitId: Ids.UnitId,
    inputs: ContainerSpec.SpecInputs,
  ) {
    const templates = yield* readDb.read(StartContainer.templateInputs(inputs));
    yield* managed.writeIntoVolumes(unitId, templates).pipe(Effect.catchTags(landSafety));
    yield* logPatches(unitId, templates);
  });

  /**
   * Attaches the console before `docker start` (like `docker start -a`) so initial startup output
   * is not lost. Attach failures do not fail the start; `ConsoleAttach` retries in the background.
   */
  const attachConsole = (unitId: Ids.UnitId, containerId: string, generation: number) =>
    consoles.attach(unitId, ContainerId.make(containerId), generation).pipe(
      Effect.timeoutOption(CONSOLE_ATTACH_TIMEOUT),
      Effect.flatMap((attached) =>
        Option.isSome(attached)
          ? Effect.void
          : logger.emit("console.attach.failed", { unitId, reason: "timeout" }, "warn"),
      ),
      Effect.catch((error) =>
        logger.emit("console.attach.failed", { unitId, reason: error._tag }, "warn"),
      ),
    );

  /** Returns `null` until `NodeProbe` determines the cgroup driver to avoid reading the wrong path. */
  const oomBaseline = Effect.fn("StartUnit.oomBaseline")(function* (containerId: string) {
    const capabilities = yield* probe.capabilities;
    if (Option.isNone(capabilities)) return null;
    const driver = capabilities.value.cgroupDriver;
    const path = ContainerSpec.cgroupPathOf(cgroupRoot, driver, containerId);
    return yield* host.readCgroupMetrics(path).pipe(
      Effect.map((metrics) => metrics.memory.events?.oomKill ?? null),
      Effect.catchTags({
        CgroupNotFound: () =>
          Effect.as(logger.emit("unit.cgroup.missing", { containerId, path }, "warn"), null),
      }),
    );
  });

  const containerFor = Effect.fn("StartUnit.containerFor")(function* (
    unitId: Ids.UnitId,
    reuse: boolean,
  ) {
    const unit = yield* readDb.read(ReconcileRows.readUnit(unitId));
    const applied = Option.getOrNull(Option.map(unit, (found) => found.facts));
    if (
      reuse &&
      applied !== null &&
      applied.appliedContainerId !== null &&
      applied.appliedSpecId !== null
    ) {
      const inputs = yield* readDb.read(ContainerSpec.readInputs(unitId, "applied"));
      yield* StartContainer.requirePrepared(inputs);
      return { inputs, containerId: applied.appliedContainerId, running: false };
    }
    return yield* container.reconcileSpec(unitId);
  });

  const startUnderLocks = Effect.fn("StartUnit.startUnderLocks")(function* (
    inputs: ContainerSpec.SpecInputs,
    containerId: string,
    request: StartRequest,
  ) {
    const unitId = inputs.unit.facts.unitId;
    const volumeIds = Arr.map(inputs.mounts, (mount) => mount.volumeId);
    const id = ContainerId.make(containerId);
    yield* locks.withVolumes(
      volumeIds,
      Effect.gen(function* () {
        const found = yield* container.inspectRecorded(containerId);
        if (Option.isNone(found)) {
          return yield* EngineNotFound.make({
            operation: "inspect container",
            kind: "container",
            id: containerId,
          });
        }
        // Check the bind sources this container was actually created with, since crash restarts
        // reuse the old container regardless of files added or deleted since.
        const bound = Arr.filterMap(found.value.mounts, (mount) =>
          mount.type === "bind" ? Result.succeed(mount.source) : Result.failVoid,
        );
        yield* StartContainer.requirePresent(engine, inputs);
        // Ignore locks held by the calling operation (e.g. a restore restarting its stopped units).
        const busy = yield* readDb.read(
          ReconcileRows.volumesLockedByOther(volumeIds, request.operationId),
        );
        if (busy.length > 0) {
          return yield* Conflict.make({
            code: "start_safety_failed",
            detail: `A mounted volume is busy with operation ${Arr.join(busy, ", ")}. Start the server when it finishes.`,
          });
        }
        yield* managed.verifySources(unitId, bound).pipe(Effect.catchTags(sourceSafety));
        if (!request.reuse) yield* prepareFiles(unitId, inputs);
        yield* request.starting(true).pipe(
          Effect.andThen(attachConsole(unitId, containerId, request.generation)),
          Effect.andThen(
            engine.startContainer(id).pipe(
              Effect.timeoutOrElse({
                duration: DOCKER_START_TIMEOUT,
                orElse: () =>
                  Effect.fail(
                    EngineOffline.make({ operation: "start container", cause: "timed out" }),
                  ),
              }),
              // If the `start` response was lost or timed out, a newer `StartedAt` proves the
              // container actually started (even if it already exited).
              Effect.catchTags({
                EngineOffline: (error) =>
                  Effect.flatMap(
                    Effect.orElseSucceed(container.inspectRecorded(containerId), Option.none),
                    (after) =>
                      Option.exists(after, (shown) => ranSince(found.value, shown))
                        ? Effect.void
                        : Effect.fail(error),
                  ),
              }),
            ),
          ),
          // Also run on interruption so a manual Stop cancels a blocked `docker start`.
          Effect.onError(() => Effect.andThen(consoles.detach(unitId), request.starting(false))),
        );
      }),
    );
  });

  const start = Effect.fn("StartUnit.start")(function* (unitId: Ids.UnitId, request: StartRequest) {
    const target = yield* containerFor(unitId, request.reuse);
    if (target.running) {
      return { _tag: "alreadyRunning", containerId: target.containerId } satisfies Launched;
    }
    yield* startUnderLocks(target.inputs, target.containerId, request);
    const after = yield* container.inspectRecorded(target.containerId);
    const startedAt = Option.getOrNull(
      Option.flatMap(after, (found) =>
        Option.fromNullishOr(EngineTime.nanos(found.state.startedAt)),
      ),
    );
    if (startedAt === null) {
      return yield* EngineNotFound.make({
        operation: "inspect container",
        kind: "container",
        id: target.containerId,
      });
    }
    const baseline = yield* oomBaseline(target.containerId);
    return {
      _tag: "started",
      containerId: target.containerId,
      generation: request.generation,
      engineStartedAt: startedAt,
      oomBaseline: baseline,
    } satisfies Launched;
  });

  return { preflight, ensureNetwork, start };
});
