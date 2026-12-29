/**
 * Starts a unit's container: checks that it may start, keeps or replaces the container, writes its
 * managed files, attaches its console and asks the engine.
 */
import { Ids } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import * as Policy from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import {
  EngineConflict,
  EngineNotFound,
  EngineOffline,
} from "@alloco/runtime/engine/EngineErrors.ts";
import { ContainerId, type ContainerInspect } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { inspectUnitContainer, namedFor } from "@alloco/runtime/engine/UnitContainer.ts";
import { preparedMount } from "@alloco/runtime/engine/VolumePresence.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BuildRows from "#builds/BuildRows.ts";
import { ipv6NetworkOf } from "#catalog/AddressPool.ts";
import * as Builtins from "#catalog/BuiltinVariables.ts";
import * as Environment from "#catalog/Environment.ts";
import * as HostPorts from "#catalog/HostPorts.ts";
import { Registries } from "#catalog/Registries.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import * as Locks from "#ops/Locks.ts";
import { optionalVariables, recipeOfSpec, unsealedSecret } from "#recipes/RecipeRevisions.ts";
import { KeyPatches } from "#storage/KeyPatches.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import type { TemplateInputs } from "#storage/Templates.ts";
import { requireComplete } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/Volumes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { NodeCapabilities } from "#system/NodeCapabilities.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { EngineAvailability } from "./EngineAvailability.ts";
import * as EngineTime from "./EngineTime.ts";
import { readUnit, type UnitRow } from "./reconciler/ReconcileRows.ts";
import { DiskLimitExceeded, overCapOf } from "./UnitErrors.ts";

const CONSOLE_ATTACH_TIMEOUT = Duration.seconds(10);
const START_TIMEOUT = Duration.seconds(60);
const LIST = new Intl.ListFormat("en", { type: "conjunction" });

const notStartable = (detail: string) => Conflict.make({ code: "unit_not_startable", detail });
const unsafe = (detail: string) => Conflict.make({ code: "start_safety_failed", detail });

const symlinkRefused = ({ path }: { readonly path: string }) =>
  unsafe(`${path} is a symlink: alloco refuses to follow it.`);
const quotaFailed = ({ errno }: { readonly errno: string }) =>
  notStartable(`The host refused to read or set a volume's disk quota (${errno}).`);

/** What the unit's managed files are filled in with. */
const templateInputs = Effect.fn("StartContainer.templateInputs")(function* (
  inputs: ContainerSpec.SpecInputs,
) {
  const { unit, variables, ports, environment } = inputs;
  const found = yield* recipeOfSpec(inputs.specId).pipe(
    Effect.catchTags({ RecipeInvalid: () => Effect.succeedNone }),
  );
  const recipe = Option.getOrNull(found);
  const unsealed = recipe === null ? Option.none() : unsealedSecret(recipe, variables);
  if (Option.isSome(unsealed)) {
    return yield* notStartable(
      `Set ${unsealed.value.key} as a secret before starting this server.`,
    );
  }
  const templates: TemplateInputs = {
    builtins: {
      organisation: unit.organisationName,
      project: unit.projectName,
      server: unit.name,
      domain: yield* Builtins.primaryClaim(unit.unitId),
      ports: recipe === null ? [] : Builtins.namedPorts(recipe.ports, ports),
    },
    environment,
    optional: recipe === null ? new Set<string>() : optionalVariables(recipe),
  };
  return templates;
});

const Published = Schema.Struct({
  named: Schema.String,
  protocol: Schema.Literals(["tcp", "udp"]),
  port: Schema.Int,
});
const publishedPorts = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT c.host_port || '/' || c.protocol AS named, c.protocol, c.host_port AS port
      FROM port_claim c JOIN unit_port p ON p.id = c.port_id
      WHERE p.unit_id = ${unitId} ORDER BY c.host_port, c.protocol
    `.pipe(Rows.all(Published)),
  );

/** The operations other than `own` that hold one of `volumes`. */
const holdersOf = (volumes: ReadonlyArray<Ids.VolumeId>, own: Ids.OperationId | null) =>
  ReadSql.use((sql) =>
    sql`
      SELECT DISTINCT operation_id AS id FROM operation_lock
      WHERE ${sql.in("resource_key", Arr.map(volumes, Locks.volumeLock))}
        AND operation_id IS NOT ${own}
      ORDER BY operation_id
    `.pipe(Rows.ids),
  );

interface StartRequest {
  /** A crash restart: the container and its files stay as they are. */
  readonly reuse: boolean;
  /** The operation that starts it, whose own volume locks do not count. */
  readonly operationId: Ids.OperationId | null;
  readonly generation: number;
  /** Told as the console is attached, and when the start fails after that. */
  readonly starting: (on: boolean) => Effect.Effect<void>;
}

export const make = Effect.fn("StartContainer.make")(function* () {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const logger = yield* Logger;
  const locks = yield* VolumeStartLocks;
  const node = yield* NodeCapabilities;
  const secrets = yield* Secrets;
  const managed = yield* ManagedFiles;
  const keyPatches = yield* KeyPatches;
  const consoles = yield* ConsoleBroker;
  const volumes = yield* Volumes;
  const hostPorts = yield* HostPorts.HostPorts;
  const registries = yield* Registries;
  const phase = yield* EngineAvailability;

  const unitOf = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const unit = yield* readDb.read(readUnit(unitId));
    if (Option.isNone(unit)) return yield* notStartable("The server no longer exists.");
    return unit.value;
  });

  const inspect = (containerId: string) =>
    engine
      .inspectContainer(ContainerId.make(containerId))
      .pipe(Effect.asSome, Effect.catchTags({ EngineNotFound: () => Effect.succeedNone }));

  /** Refuses a start whose published ports a process outside alloco holds. */
  const refuseHeldPorts = Effect.fn("StartContainer.refuseHeldPorts")(function* (
    unitId: Ids.UnitId,
  ) {
    const published = yield* readDb.read(publishedPorts(unitId));
    if (published.length === 0) return;
    const inUse = yield* hostPorts.inUse;
    const held = Arr.filter(published, (port) => HostPorts.holds(inUse, port.protocol, port.port));
    if (held.length === 0) return;
    // Its own running container may hold them.
    const { appliedContainerId } = yield* unitOf(unitId);
    const own = appliedContainerId === null ? Option.none() : yield* inspect(appliedContainerId);
    if (Option.exists(own, (found) => found.state.running)) return;
    const named = LIST.format(Arr.map(held, (port) => port.named));
    return yield* Conflict.make({
      code: "port_unavailable",
      detail: `${held.length === 1 ? `Port ${named} is` : `Ports ${named} are`} in use by a process outside alloco. Stop it, or publish the server on another port, then start it.`,
    });
  });

  /** What refuses a start before anything is touched. */
  const preflight = Effect.fn("StartContainer.preflight")(function* (unitId: Ids.UnitId) {
    const missing = yield* node.missingControllers;
    if (missing.length > 0) {
      return yield* notStartable(
        `This node has no ${Arr.join(missing, ", ")} cgroup controller: the server's limits could not be enforced.`,
      );
    }
    const over = yield* volumes.overCapVolumes(unitId).pipe(
      Effect.catchTags({
        NotFound: () => Effect.succeed([]),
        // A missing directory is a lost volume, and the start says what to do about one.
        QuotaError: (error) => (error.errno === "ENOENT" ? Effect.succeed([]) : quotaFailed(error)),
      }),
    );
    yield* refuseHeldPorts(unitId);
    if (over.length > 0) {
      return yield* DiskLimitExceeded.make({ unitId, volumes: Arr.map(over, overCapOf) });
    }
  });

  const projectNetwork = (unit: UnitRow) =>
    Effect.map(engine.listNetworks({ [Label.project]: unit.projectId }), Arr.head);

  const ipv6Of = (unit: UnitRow) =>
    Effect.map(node.ipv6, (on) =>
      on ? Option.getOrUndefined(ipv6NetworkOf(unit.subnet)) : undefined,
    );

  const networkFor = Effect.fn("StartContainer.networkFor")(function* (unit: UnitRow) {
    const existing = yield* projectNetwork(unit);
    if (Option.isSome(existing)) return;
    const ipv6 = yield* ipv6Of(unit);
    yield* engine
      .createNetwork({
        name: ContainerSpec.networkName(engine.installation, unit.projectId),
        kind: "project-network",
        labels: {
          [Label.project]: unit.projectId,
          [Label.organisation]: unit.organisationId,
        },
        subnet: unit.subnet,
        ...(ipv6 === undefined ? {} : { ipv6 }),
      })
      .pipe(
        Effect.catchTags({
          // Another server of the project started first.
          EngineConflict: (conflict) =>
            Effect.flatMap(projectNetwork(unit), (made) =>
              Option.isSome(made) ? Effect.void : Effect.fail(conflict),
            ),
        }),
      );
  });

  const volumeMounts = (inputs: ContainerSpec.SpecInputs) =>
    Effect.forEach(inputs.mounts, (mount) => preparedMount(engine, mount), {
      concurrency: 1,
    }).pipe(
      Effect.catchTags({
        VolumeUnprepared: ({ volumeId }) =>
          notStartable(
            `${volumeId} is not prepared yet. Prepare the volume before starting the server.`,
          ),
        VolumeLost: (lost) =>
          notStartable(
            `${lost.message}. Put its directory back with its files and restart Alloco, or detach the volume.`,
          ),
      }),
    );

  const openSecrets = (inputs: ContainerSpec.SpecInputs) =>
    Effect.forEach(
      Environment.secretsOf(inputs.variables),
      ({ key, version }) => {
        const unsealable = () =>
          notStartable(
            `The secret ${key} cannot be unsealed with this node's key: set it again, then start.`,
          );
        return secrets.decryptVersion(version).pipe(
          Effect.map((value) => [version, value] as const),
          Effect.catchTags({ SecretDecryptError: unsealable, SecretNotFound: unsealable }),
        );
      },
      { concurrency: 1 },
    ).pipe(Effect.map((opened) => new Map(opened)));

  /** The container the saved configuration asks for. */
  const desiredOf = Effect.fn("StartContainer.desiredOf")(function* (
    inputs: ContainerSpec.SpecInputs,
  ) {
    const { unit, spec: process } = inputs;
    const network = yield* projectNetwork(unit);
    const ipv6 = Option.isSome(network) ? network.value.ipv6 : (yield* ipv6Of(unit)) !== undefined;
    const templates = yield* readDb.read(templateInputs(inputs));
    const secrets = yield* openSecrets(inputs);
    const env = yield* ContainerSpec.requireEnv(
      inputs.variables,
      secrets,
      process.env,
      Builtins.valuesOf(templates.builtins),
    );
    const materialized = yield* managed.materialize(unit.unitId, templates, process.user);
    const files = Arr.map(materialized, (file) => file.mount);
    const { installation } = engine;
    const spec = ContainerSpec.build(inputs, { installation, managed: files, env, ipv6 });
    return { spec, hash: Policy.specHash(spec), files };
  });
  type Desired = Effect.Success<ReturnType<typeof desiredOf>>;

  const create = Effect.fn("StartContainer.create")(function* (
    inputs: ContainerSpec.SpecInputs,
    { spec, files }: Desired,
  ) {
    const attempt = Effect.gen(function* () {
      const mounts = ContainerSpec.sortedMounts([...(yield* volumeMounts(inputs)), ...files]);
      const now = yield* phase.current;
      if (now !== "ready") {
        return yield* EngineOffline.make({ operation: "create container", cause: now });
      }
      return yield* engine.createContainer({ ...spec, mounts });
    });
    return yield* attempt.pipe(
      Effect.catchTags({
        EngineNotFound: (missing) => {
          if (missing.kind !== "image") return Effect.fail(missing);
          if (BuildRows.isBuiltDigest(spec.image)) {
            return notStartable(BuildRows.goneDetail(inputs.spec.image));
          }
          return registries.authFor(inputs.unit.projectId, spec.image).pipe(
            Effect.flatMap((auth) => engine.pullImage(spec.image, auth)),
            Effect.andThen(attempt),
          );
        },
      }),
    );
  });

  /** Refuses to make a container beside a copy that also carries the unit's name. */
  const refuseCopies = Effect.fn("StartContainer.refuseCopies")(function* (
    unitId: Ids.UnitId,
    current: string | null,
    name: string,
  ) {
    const labels = { [Label.unit]: unitId, [Label.kind]: "server" };
    const containers = yield* engine.listContainers(labels);
    const copies = Arr.filter(
      containers,
      (container) =>
        container.id !== current &&
        (container.name === name || namedFor(engine.installation, unitId, container.name)),
    );
    if (copies.length === 0) return;
    const names = Arr.join(
      Arr.map(copies, (container) => container.name),
      ", ",
    );
    return yield* EngineConflict.make({
      operation: "replace the server's container",
      detail: `${names} also claims server ${unitId}'s name: remove the copy before starting`,
    });
  });

  /** Records the container and what it was made from; `null` for one alloco cannot tell. */
  const recordContainer = (
    unitId: Ids.UnitId,
    containerId: string,
    made: { readonly specId: Ids.SpecId; readonly config: string } | null,
  ) =>
    commits.commit(
      Effect.as(
        WriteSql.use(
          (sql) => sql`
            UPDATE unit SET applied_container_id = ${containerId},
              applied_spec_id = ${made?.specId ?? null}, applied_config = ${made?.config ?? null},
              applied_limits_json = ${made === null ? null : sql`limits_json`}
            WHERE id = ${unitId}
          `,
        ),
        { result: undefined },
      ),
    );

  /**
   * The unit's container as its saved configuration asks for it: the one it has if it runs or
   * matches, else a new one.
   */
  const reconciled = Effect.fn("StartContainer.reconciled")(function* (unitId: Ids.UnitId) {
    const [inputs, config] = yield* readDb.read(
      Effect.all([ContainerSpec.readInputs(unitId, "desired"), UnitConfig.fingerprint(unitId)], {
        concurrency: 1,
      }),
      { snapshot: true },
    );
    const { unit, specId } = inputs;
    yield* volumeMounts(inputs);
    const found = yield* inspectUnitContainer(engine, unitId, unit.appliedContainerId);
    const current = Option.getOrNull(found);
    const known = current?.id === unit.appliedContainerId && unit.appliedSpecId !== null;
    if (current?.state.running === true && known) {
      return { inputs, containerId: current.id, running: true };
    }
    const desired = yield* desiredOf(inputs);
    const matches = current?.labels[Label.spec] === desired.hash;
    if (current?.state.running === true) {
      yield* recordContainer(unitId, current.id, matches ? { specId, config } : null);
      return { inputs, containerId: current.id, running: true };
    }
    const network = desired.spec.network;
    const kept =
      current !== null &&
      matches &&
      // Someone may have disconnected it by hand.
      (network.mode !== "bridge" || Object.hasOwn(current.networks, network.network)) &&
      (current.state.status === "created" || current.state.status === "exited");
    if (!kept) {
      yield* refuseCopies(unitId, current?.id ?? null, desired.spec.name);
      yield* networkFor(unit);
      if (current !== null) {
        yield* engine
          .removeContainer(current.id)
          .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
      }
    }
    const containerId = kept ? current.id : yield* create(inputs, desired);
    yield* recordContainer(unitId, containerId, { specId, config });
    yield* managed.pruneSources(
      unitId,
      Arr.map(desired.files, (file) => file.source),
    );
    return { inputs, containerId, running: false };
  });

  const containerFor = Effect.fn("StartContainer.containerFor")(function* (
    unitId: Ids.UnitId,
    reuse: boolean,
  ) {
    const { appliedContainerId, appliedSpecId } = yield* unitOf(unitId);
    if (!reuse || appliedContainerId === null || appliedSpecId === null) {
      // Refused when someone starts it by hand meanwhile: what runs is kept, never killed.
      return yield* Bounded.retry(reconciled(unitId), {
        times: 1,
        while: ({ _tag }) => _tag === "EngineConflict",
      });
    }
    const inputs = yield* readDb.read(ContainerSpec.readInputs(unitId, "applied"));
    return { inputs, containerId: ContainerId.make(appliedContainerId), running: false };
  });

  /** Key patches never keep a server from starting: what goes wrong is logged. */
  const applyPatches = Effect.fn("StartContainer.applyPatches")(function* (
    unitId: Ids.UnitId,
    templates: TemplateInputs,
  ) {
    const failed = { files: [], warnings: [{ target: null, key: null, reason: "not applied" }] };
    const report = yield* Effect.orElseSucceed(keyPatches.apply(unitId, templates), () => failed);
    for (const { target, applied, written } of report.files) {
      const patched = { unitId, target, keys: Arr.join(applied, ","), written };
      yield* logger.emit("unit.keys.applied", patched, "debug");
    }
    for (const { target, key, reason } of report.warnings) {
      yield* logger.emit("unit.keys.warning", { unitId, target, key, reason }, "warn");
    }
  });

  const writeFiles = Effect.fn("StartContainer.writeFiles")(function* (
    unitId: Ids.UnitId,
    inputs: ContainerSpec.SpecInputs,
  ) {
    const templates = yield* readDb.read(templateInputs(inputs));
    yield* managed.writeIntoVolumes(unitId, templates).pipe(
      Effect.catchTags({
        FilesPathRefused: (error) => unsafe(`Managed file ${error.message}.`),
        FilesOverDiskLimit: ({ volumeId }) =>
          unsafe(`Managed files don't fit in volume ${volumeId}. Raise its cap or free up space.`),
        NotFound: ({ resource }) => unsafe(`Volume ${resource} is gone.`),
        QuotaError: quotaFailed,
      }),
    );
    yield* applyPatches(unitId, templates);
  });

  /** Before the start, so that no output is lost. A start goes on without its console. */
  const attachConsole = (unitId: Ids.UnitId, containerId: ContainerId, generation: number) =>
    consoles.attach(unitId, containerId, generation).pipe(
      Effect.timeout(CONSOLE_ATTACH_TIMEOUT),
      Effect.catch((error) =>
        logger.emit("console.attach.failed", { unitId, reason: error._tag }, "warn"),
      ),
    );

  const startEngine = (containerId: ContainerId, before: ContainerInspect) =>
    engine.startContainer(containerId).pipe(
      Effect.timeoutOrElse({
        duration: START_TIMEOUT,
        orElse: () =>
          Effect.fail(EngineOffline.make({ operation: "start container", cause: "timed out" })),
      }),
      Effect.catchTags({
        // The answer was lost: a newer start time proves that the container started.
        EngineOffline: (error) =>
          Effect.flatMap(Effect.orElseSucceed(inspect(containerId), Option.none), (after) =>
            Option.exists(
              after,
              ({ state }) =>
                state.startedAt !== before.state.startedAt &&
                EngineTime.nanos(state.startedAt) !== null,
            )
              ? Effect.void
              : Effect.fail(error),
          ),
      }),
    );

  const present = Effect.fnUntraced(function* (containerId: ContainerId) {
    const found = yield* inspect(containerId);
    if (Option.isSome(found)) return found.value;
    const operation = "inspect container";
    return yield* EngineNotFound.make({ operation, kind: "container", id: containerId });
  });

  /** `engineStartedAt` is `null` when the container ran already. */
  const start = Effect.fn("StartContainer.start")(function* (
    unitId: Ids.UnitId,
    request: StartRequest,
  ) {
    const { inputs, containerId, running } = yield* containerFor(unitId, request.reuse);
    if (running) return { containerId, engineStartedAt: null };
    const volumeIds = Arr.map(inputs.mounts, (mount) => mount.volumeId);
    yield* locks.withVolumes(
      volumeIds,
      Effect.gen(function* () {
        const before = yield* present(containerId);
        yield* readDb.read(requireComplete({ unit: unitId }));
        yield* volumeMounts(inputs);
        const busy = yield* readDb.read(holdersOf(volumeIds, request.operationId));
        if (busy.length > 0) {
          const operations = Arr.join(
            Arr.map(busy, ({ id }) => id),
            ", ",
          );
          return yield* unsafe(
            `A mounted volume is busy with operation ${operations}. Start the server when it finishes.`,
          );
        }
        // Of the container as it was made: files may have come and gone since.
        const sources = Arr.map(
          Arr.filter(before.mounts, (mount) => mount.type === "bind"),
          (mount) => mount.source,
        );
        yield* managed.verifySources(unitId, sources).pipe(
          Effect.catchTags({
            NotFound: ({ resource }) => unsafe(`The managed file source ${resource} is missing.`),
            SymlinkRefused: symlinkRefused,
          }),
        );
        if (!request.reuse) yield* writeFiles(unitId, inputs);
        yield* request.starting(true).pipe(
          Effect.andThen(attachConsole(unitId, containerId, request.generation)),
          Effect.andThen(startEngine(containerId, before)),
          // Also when a Stop interrupts it.
          Effect.onError(() => Effect.andThen(consoles.detach(unitId), request.starting(false))),
        );
      }),
    );
    const { state } = yield* present(containerId);
    return { containerId, engineStartedAt: EngineTime.nanos(state.startedAt) };
  });

  return {
    preflight,
    ensureNetwork: (unitId: Ids.UnitId) => Effect.flatMap(unitOf(unitId), networkFor),
    start,
  };
});
