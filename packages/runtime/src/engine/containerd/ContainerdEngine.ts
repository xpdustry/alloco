import { FileMode } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { fenced } from "@alloco/core/locks/TxScope.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as PubSub from "effect/PubSub";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { NodeArchitecture } from "../../host/Architecture.ts";
import { Host } from "../../host/Host.ts";
import * as HostLock from "../../host/HostLock.ts";
import * as Native from "../../host/Native.ts";
import * as ProjectQuota from "../../host/ProjectQuota.ts";
import { CgroupMetrics } from "../../net/CgroupMetrics.ts";
import * as Names from "../../net/NetworkInterfaceNames.ts";
import { NetworkRuntime } from "../../net/NetworkRuntime.ts";
import * as Cgroups from "../Cgroups.ts";
import * as Policy from "../ContainerPolicy.ts";
import {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  type EngineFailure,
  EngineNotFound,
} from "../EngineErrors.ts";
import {
  ContainerId,
  type ContainerInspect,
  type LogOptions,
  type RawChunk,
  type EngineShape,
  type LiveMounter,
  type LiveResourceUpdate,
} from "../EngineTypes.ts";
import { createRefusal } from "../Hardening.ts";
import * as KnownSecrets from "../KnownSecrets.ts";
import { carries, isOwned, isStepWorker, Label, type Labels } from "../Labels.ts";
import * as Masking from "../Masking.ts";
import { backendSpec } from "../VolumePresence.ts";
import * as AppArmor from "./AppArmor.ts";
import * as Consoles from "./Consoles.ts";
import * as Events from "./ContainerdEvents.ts";
import {
  type Container,
  Containers,
  RuncOptions,
  Tasks,
  TaskStatus,
  type Timestamp,
} from "./ContainerdMessages.ts";
import * as Restarts from "./ContainerdRestarts.ts";
import * as Volumes from "./ContainerdVolumes.ts";
import {
  exitOf,
  type Process,
  processOf,
  startTask,
  UNKNOWN_EXIT,
  untilTaskIsFree,
} from "./ContainerdWaits.ts";
import * as Records from "./ContainerExtensionCodecs.ts";
import * as EtcFiles from "./EtcFiles.ts";
import * as Execs from "./Execs.ts";
import * as Freezer from "./Freezer.ts";
import * as Grpc from "./Grpc.ts";
import * as Healthcheck from "./Healthcheck.ts";
import * as HostFacts from "./HostFacts.ts";
import * as Images from "./Images.ts";
import * as JsonFile from "./JsonFile.ts";
import { withLease } from "./Leases.ts";
import * as LogFiles from "./LogFiles.ts";
import * as Logs from "./Logs.ts";
import * as LogTargets from "./LogTargets.ts";
import * as Networks from "./Networks.ts";
import * as OciSpec from "./OciSpec.ts";
import * as Probes from "./Probes.ts";
import * as Registry from "./Registry.ts";
import * as Signals from "./Signals.ts";
import * as Snapshots from "./Snapshots.ts";
import * as UserNamespace from "./UserNamespace.ts";
import * as Versions from "./Versions.ts";

const RUNTIME = "io.containerd.runc.v2";
const STOP_TIMEOUT_SECONDS = 10;
const KILL_TIMEOUT = "30 seconds";
const PRIVATE_DIR = FileMode.dirOf({ owner: { r: true, w: true, x: true } });
const EXECUTABLE = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});

export interface Options {
  readonly installation: string;
  /** What must survive a reboot: records of volumes and networks, and logs. */
  readonly engineDir: string;
  /** On a tmpfs: what is in it means nothing after a reboot. */
  readonly stateDir: string;
  /** A static init, such as `catatonit`. */
  readonly initPath: string;
  readonly socketPath?: string;
  /** Never creates a container, so it does not need the init or AppArmor's tools on this host. */
  readonly onlyRemoves?: boolean;
}

const HOST_ETC = Arr.map(["/etc/hosts", "/etc/resolv.conf"], (path) => ({
  source: path,
  target: path,
  readOnly: true,
}));
/** Keeps the snapshot it names from containerd's garbage collector while the container exists. */
const VIEW_LABEL = `containerd.io/gc.ref.snapshot.${Snapshots.SNAPSHOTTER}`;
const encoder = new TextEncoder();
const LOG_LIMIT_BYTES = 10 * 1024 * 1024;

/**
 * The init as a file on the host, where runc looks for it: alloco's own may be in its image. Named
 * after its content, so a container keeps the one it was made with.
 */
const installInit = Effect.fnUntraced(
  function* (fs: FileSystem.FileSystem, { engineDir, initPath }: Options) {
    const bytes = yield* fs.readFile(initPath);
    const path = `${engineDir}/bin/init-${Crypto.sha256Hex(bytes).slice(0, 16)}`;
    if (yield* fs.exists(path)) return path;
    yield* fs.makeDirectory(`${engineDir}/bin`, { recursive: true, mode: PRIVATE_DIR });
    yield* fs.writeFile(`${path}.next`, bytes);
    yield* fs.chmod(`${path}.next`, EXECUTABLE);
    yield* fs.rename(`${path}.next`, path);
    return path;
  },
  Effect.mapError((error) =>
    EngineError.make({ operation: "install the init", detail: error.message }),
  ),
);

interface Found {
  readonly id: ContainerId;
  readonly container: Container;
  readonly created: Records.Created;
}

const isoOf = (time: Timestamp | undefined): string | null =>
  time === undefined || time.seconds <= 0
    ? null
    : DateTime.formatIso(DateTime.makeUnsafe(time.seconds * 1000 + Math.floor(time.nanos / 1e6)));

const isLive = (process: Process | null) =>
  process !== null &&
  (process.status === TaskStatus.running ||
    process.status === TaskStatus.paused ||
    process.status === TaskStatus.pausing);

/** Only cgroup.events confirms that every writer has stopped. */
const withFreezer = (process: Process): Process =>
  isLive(process)
    ? { ...process, status: Freezer.isFrozen(process.pid) ? TaskStatus.paused : TaskStatus.running }
    : process;

const isPaused = (process: Process | null) =>
  process?.status === TaskStatus.paused || process?.status === TaskStatus.pausing;

/** containerd has no record of a container that never ran a task. */
const statusOf = (process: Process | null, hasStarted: boolean) => {
  if (isPaused(process)) return "paused";
  if (isLive(process)) return "running";
  return process?.status === TaskStatus.stopped || (process === null && hasStarted)
    ? "exited"
    : "created";
};

const attributesOf = ({ container, created }: Pick<Found, "container" | "created">): Labels => ({
  ...container.labels,
  name: created.name,
  image: created.image,
});

export const make = Effect.fn("ContainerdEngine.make")(function* <E, R>(
  options: Options,
  connecting: Effect.Effect<Grpc.Connection, E, R>,
) {
  const connection = yield* connecting;
  const { installation, engineDir, stateDir } = options;
  const owner = yield* Effect.scope;
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  const metrics = yield* CgroupMetrics;
  const runtime = yield* NetworkRuntime;
  const architecture = yield* NodeArchitecture;
  const libc = yield* Effect.mapError(Native.loadContainers, (detail) =>
    EngineError.make({ operation: "load libc", detail }),
  );
  const lsm = options.onlyRemoves === true ? "none" : yield* AppArmor.load;
  const bootId = yield* HostFacts.bootId(fs);
  const { resolveImage } = yield* Registry.make;
  const images = Images.make({ connection, architecture, resolveImage });
  const snapshots = Snapshots.make({ connection, libc, host, fs, viewsDir: `${stateDir}/v` });
  const logs = Logs.make({ fs, dir: `${engineDir}/logs` });
  const logTargets = LogTargets.make({
    fs,
    engineDir,
  });
  const etc = EtcFiles.make({ fs, dir: `${stateDir}/etc` });
  const networks = Networks.make({ fs, dir: `${engineDir}/networks`, installation, runtime });
  const initPath =
    options.onlyRemoves === true ? options.initPath : yield* installInit(fs, options);
  const creating = yield* Lease.mutex(LockOrder.Locks.containerCreate);
  const tasks = Lease.keyed(LockOrder.Locks.containerTask);
  const local = yield* PubSub.unbounded<Events.LocalEvent>();

  const askOf = (operation: string, id: string): Grpc.Ask => ({
    operation,
    target: { kind: "container", id },
  });

  const publish = Effect.fnUntraced(function* (
    id: string,
    action: string,
    attributes: Labels = {},
    since?: bigint,
  ) {
    const timeNano = since ?? (yield* Clock.currentTimeNanos);
    yield* PubSub.publish(local, { id, action, attributes, timeNano });
  });

  const readRecord = Effect.fnUntraced(function* (operation: string, container: Container) {
    const created = yield* Records.created.unpack(operation, container.extensions[Records.CREATED]);
    return { id: ContainerId.make(container.id), container, created } satisfies Found;
  });

  const find = Effect.fnUntraced(function* (operation: string, id: string) {
    const { container } = yield* connection.call(Containers.Get, { id }, askOf(operation, id));
    if (container === undefined || !isOwned("container", installation, container.labels)) {
      return yield* EngineNotFound.make({ operation, kind: "container", id });
    }
    return yield* readRecord(operation, container);
  });

  const knownSecrets = yield* KnownSecrets.KnownSecrets;
  const masks = new Map<string, Masking.Mask>();

  /** One for as long as the container exists, so that it learns every value its server ever has. */
  const maskOf = Effect.fnUntraced(function* (operation: string, id: string) {
    const known = masks.get(id);
    if (known !== undefined) return known;
    const { container, created } = yield* find(operation, id);
    const started = Arr.map(created.secrets ?? [], (secret) => Redacted.make(secret));
    const made = yield* KnownSecrets.maskOf(knownSecrets, container.labels, started);
    const raced = masks.get(id);
    if (raced !== undefined) return raced;
    masks.set(id, made);
    return made;
  });

  const consoles = Consoles.make({ libc, fs, dir: `${stateDir}/io`, logs, maskOf, owner });
  const execs = Execs.make({ connection, consoles, owner });

  /** The node, or a command an operator runs in its image: both mount every volume's directory. */
  const isNode = ({ extensions, labels }: Container) =>
    extensions[Records.SELF] !== undefined || labels[Label.tool] !== undefined;
  const isMadeByEngine = ({ extensions }: Container) => extensions[Records.CREATED] !== undefined;

  const stored = (operation: string) =>
    Effect.map(
      Stream.runCollect(connection.stream(Containers.ListStream, {}, { operation })),
      (answers) =>
        Arr.flatMap(answers, ({ container }) => (container === undefined ? [] : [container])),
    );

  const everyContainer = (operation: string) =>
    Effect.flatMap(stored(operation), (all) =>
      Effect.forEach(
        Arr.filter(all, isMadeByEngine),
        (container) => readRecord(operation, container),
        { concurrency: 1 },
      ),
    );

  const owned = (operation: string) =>
    Effect.map(everyContainer(operation), (found) =>
      Arr.filter(found, ({ container }) => isOwned("container", installation, container.labels)),
    );

  const volumes = Volumes.make({
    fs,
    dir: `${engineDir}/volumes`,
    installation,
    userOf: (name) =>
      Effect.map(owned("remove volume"), (all) =>
        Option.map(
          Arr.findFirst(all, ({ created }) => created.mounts.some((mount) => mount.name === name)),
          ({ id }) => id,
        ),
      ),
  });

  yield* volumes.expectAll;

  const containerdTask = (operation: string, id: string) =>
    processOf(connection, { container_id: id }, askOf(operation, id));

  /** Its process, running or ended; `null` before its first start and after a reboot. */
  const taskOf = (operation: string, id: string) =>
    Effect.map(containerdTask(operation, id), (process) => process && withFreezer(process));

  const probes = yield* Probes.make({
    livenessOf: (id) =>
      Effect.map(taskOf("check health", id), (process) => {
        if (isPaused(process)) return "paused";
        return isLive(process) ? "running" : "ended";
      }),
    changed: (id, health) => publish(id, `health_status: ${health}`),
  });

  const requireLive = Effect.fnUntraced(function* (operation: string, id: string) {
    const process = yield* taskOf(operation, id);
    if (process === null || !isLive(process)) {
      return yield* EngineConflict.make({ operation, detail: `Container ${id} is not running.` });
    }
    return process;
  });

  const { events } = Events.make({
    connection,
    installation,
    local,
    describe: (id) => Effect.map(find("events", id), attributesOf),
    describeAll: Effect.map(
      owned("events"),
      (all) => new Map(Arr.map(all, (each) => [each.id, attributesOf(each)] as const)),
    ),
  });

  const version = Versions.read(connection);

  const ping = version.pipe(
    Effect.flatMap(Versions.requireSupported),
    Effect.catchTags({
      EngineNotFound: (error) => Effect.die(error),
      EngineConflict: (error) => Effect.die(error),
      EngineBadRequest: (error) => Effect.die(error),
    }),
  );

  const info: EngineShape["info"] = Effect.gen(function* () {
    const facts = yield* HostFacts.read(fs);
    return {
      ...facts,
      serverVersion: yield* version,
      lsm,
      forwardingRefused: yield* runtime.forwardingRefused,
    };
  }).pipe(
    Effect.catchTags({
      EngineNotFound: (error) => Effect.die(error),
      EngineConflict: (error) => Effect.die(error),
      EngineBadRequest: (error) => Effect.die(error),
    }),
    Effect.withSpan("Engine.info"),
  );

  const hostMountOf = Effect.fnUntraced(function* (operation: string, mount: Policy.ResolvedMount) {
    const { kind, source, target, readOnly } = mount;
    const isVolume = kind === "volume";
    return {
      source: isVolume ? yield* volumes.locate(operation, source) : source,
      name: isVolume ? source : null,
      target,
      readOnly,
    };
  });

  const invalid = (resolved: Policy.Resolved, image: Images.Resolved): string | undefined => {
    if (OciSpec.argsOf(resolved.process, image.config).length === 0) {
      return `The image ${resolved.image} has no command. Set one.`;
    }
    const isNamed = (name: string) => name !== "" && !name.includes("=");
    if (!Object.keys(resolved.process.env).every(isNamed)) {
      return "An environment variable has no valid name.";
    }
    return undefined;
  };

  const logPathOf = (id: string) => LogFiles.outputOf(engineDir, id);

  /** The host IDs a new container gets. No other container has them, of any installation. */
  const reserve = Effect.fnUntraced(function* (operation: string, resolved: Policy.Resolved) {
    const existing = yield* everyContainer(operation);
    const namesake = Arr.findFirst(existing, ({ created }) => created.name === resolved.name);
    if (Option.isSome(namesake)) {
      return yield* EngineConflict.make({
        operation,
        detail: `The name ${resolved.name} is in use by container ${namesake.value.id}.`,
      });
    }
    const projectId = ProjectQuota.lowestFree(
      Arr.sort(
        Arr.flatMap(existing, ({ created }) =>
          created.projectId === null ? [] : [created.projectId],
        ),
        Order.Number,
      ),
      ProjectQuota.FIRST_PROJECT.rootfs,
    );
    if (!UserNamespace.mapsUsers(resolved)) return { projectId, hostBase: null };
    const hostBase = UserNamespace.free(
      Arr.flatMap(existing, ({ created }) => (created.hostBase === null ? [] : [created.hostBase])),
    );
    return Option.isSome(hostBase)
      ? { projectId, hostBase: hostBase.value }
      : yield* EngineError.make({
          operation,
          detail: "Every range of host user IDs is in use. Remove unused containers.",
        });
  });

  const createContainer: EngineShape["createContainer"] = Effect.fn("Engine.createContainer")(
    function* (given) {
      const operation = "create container";
      const spec = yield* backendSpec(installation, given);
      const refusal = createRefusal(spec);
      if (refusal !== undefined) {
        return yield* EngineBadRequest.make({ operation, detail: refusal });
      }
      const resolved = Policy.resolve(spec, { installation, lsm });
      const image = yield* images.resolve(operation, resolved.image);
      const problem = invalid(resolved, image);
      if (problem !== undefined) {
        return yield* EngineBadRequest.make({ operation, detail: problem });
      }
      const imageMounts = Arr.filter(resolved.mounts, ({ kind }) => kind === "image");
      const hostMounts = Arr.filter(resolved.mounts, ({ kind }) => kind !== "image");
      const mounts = yield* Effect.forEach(hostMounts, (mount) => hostMountOf(operation, mount), {
        concurrency: 1,
      });
      const mountedImages = yield* Effect.forEach(
        imageMounts,
        ({ source, target }) =>
          Effect.map(images.resolve(operation, source), ({ chainId }) => ({ target, chainId })),
        { concurrency: 1 },
      );
      const stopSignal = resolved.process.stopSignal ?? image.config.StopSignal ?? "TERM";
      yield* Signals.parse(operation, stopSignal);

      const outside = UserNamespace.outside([
        resolved.user.uid,
        resolved.user.gid,
        ...resolved.groups,
      ]);
      if (UserNamespace.mapsUsers(resolved) && outside !== undefined) {
        return yield* EngineBadRequest.make({
          operation,
          detail: `The user or group ID ${outside} is out of range. Use one from 0 to ${UserNamespace.LAST_ID}.`,
        });
      }

      return yield* creating.use(
        Effect.gen(function* () {
          const { hostBase, projectId } = yield* reserve(operation, resolved);
          const id = ContainerId.make(Crypto.randomHex(32));
          const { network } = resolved;
          const views = Arr.map(mountedImages, (mount, index) => ({
            ...mount,
            key: `${id}-${index}`,
          }));
          const runc = yield* Effect.fromResult(
            RuncOptions.encode(hostBase === null ? {} : { io_uid: hostBase, io_gid: hostBase }),
          ).pipe(
            Effect.mapError((error) => EngineError.make({ operation, detail: error.message })),
          );
          const isAlways = resolved.restart === "always";
          const make = Effect.fnUntraced(function* (lease: Grpc.LeaseId) {
            const limitedBy = yield* snapshots.prepare(operation, lease, {
              id,
              chainId: image.chainId,
              hostBase,
              limit: { projectId, bytes: resolved.rootfs.bytes },
            });
            const oci = OciSpec.make({
              id,
              resolved,
              image: image.config,
              mounts,
              etc: network.mode === "host" ? HOST_ETC : etc.mountsOf(id),
              images: yield* Effect.forEach(
                views,
                ({ target, key, chainId }) =>
                  Effect.map(snapshots.viewFor(operation, lease, { key, chainId }), (mount) => ({
                    ...mount,
                    target,
                  })),
                { concurrency: 1 },
              ),
              hostBase,
              initPath,
              architecture,
            });
            const created = yield* Records.created.pack(operation, {
              name: resolved.name,
              stopSignal,
              console: resolved.console,
              healthcheck: resolved.imageHealthcheck
                ? Healthcheck.enabled(image.config.Healthcheck)
                : null,
              restart: resolved.restart,
              image: resolved.image,
              output: isAlways ? "file" : resolved.output,
              network:
                network.mode === "bridge"
                  ? {
                      name: network.network,
                      ipv4: network.ipv4Address ?? null,
                      aliases: network.aliases ?? [],
                      ipv4Only: resolved.ipv4Only,
                    }
                  : null,
              ports: resolved.ports,
              views: Arr.map(views, ({ key }) => key),
              mounts: [
                ...Arr.map(mounts, ({ name, source, target, readOnly }) => ({
                  type: name === null ? "bind" : "volume",
                  name,
                  source,
                  destination: target,
                  readOnly,
                })),
                ...Arr.map(imageMounts, ({ source, target }) => ({
                  type: "image",
                  name: null,
                  source,
                  destination: target,
                  readOnly: true,
                })),
              ],
              hostBase,
              projectId: limitedBy,
              secrets: Arr.map(resolved.secrets, Redacted.value),
            });
            const container = {
              id,
              labels: {
                ...resolved.labels,
                ...(isAlways ? Restarts.labelsFor(logPathOf(id), "always") : {}),
                ...Record.fromEntries(
                  Arr.map(views, ({ key }, index) => [`${VIEW_LABEL}/${index}`, key] as const),
                ),
              },
              image: image.name,
              runtime: {
                name: RUNTIME,
                options: { type_url: RuncOptions.typeName, value: runc },
              },
              spec: yield* Records.spec.pack(operation, oci),
              snapshotter: Snapshots.SNAPSHOTTER,
              snapshot_key: id,
              extensions: { [Records.CREATED]: created },
            };
            yield* connection.call(Containers.Create, { container }, { operation, lease });
          });
          yield* withLease(connection, operation, make);
          const target = LogTargets.ofContainer(id, resolved.labels);
          if (Option.isSome(target) && (isAlways || resolved.output === "logged")) {
            yield* logTargets
              .write(target.value)
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("log shippers cannot find a container's log", { id, error }),
                ),
              );
          }
          return id;
        }).pipe(
          HostLock.exclusively(host, "containerIds"),
          Effect.catchTags({
            LockHeld: ({ message }) => EngineError.make({ operation, detail: message }),
            HostFsError: ({ message }) => EngineError.make({ operation, detail: message }),
          }),
        ),
      );
    },
  );

  const startOf = (operation: string, { container }: Found) => {
    const started = container.extensions[Records.STARTED];
    return started === undefined
      ? Effect.succeed(null)
      : Records.started.unpack(operation, started);
  };

  /** The cgroup lives until its task is deleted, so this holds for an ended container too. */
  const wasOomKilled = (id: string) =>
    host.readCgroupMetrics(Cgroups.containerPath(id)).pipe(
      Effect.map(({ memory }) => (memory.events?.oomKill ?? 0) > 0),
      Effect.catchTags({ CgroupNotFound: () => Effect.succeed(false) }),
    );

  const timeNow = Effect.map(DateTime.now, DateTime.formatIso);

  const recordStart = Effect.fnUntraced(function* (
    operation: string,
    id: string,
    { at, pid }: { readonly at: string; readonly pid: number },
  ) {
    const start = { at, pid, bootId };
    const started = yield* Records.started.pack(operation, start);
    yield* connection.call(
      Containers.Update,
      {
        container: { id, extensions: { [Records.STARTED]: started } },
        update_mask: { paths: [`extensions.${Records.STARTED}`] },
      },
      askOf(operation, id),
    );
    return start;
  });

  const look = Effect.fnUntraced(function* (operation: string, id: string) {
    const [found, process] = yield* Effect.all([find(operation, id), taskOf(operation, id)], {
      concurrency: "unbounded",
    });
    const started = yield* startOf(operation, found);
    const isRecorded = started?.bootId === bootId && started.pid === process?.pid;
    return { found, process, started, lacksStart: isLive(process) && !isRecorded };
  });

  /**
   * A container and its process, with the start of a live one on record. The record is missing
   * when alloco crashed right after the start, or when containerd's restart monitor made it.
   */
  const lookLocked = Effect.fnUntraced(function* (operation: string, id: string) {
    const seen = yield* look(operation, id);
    if (seen.process === null || !isLive(seen.process)) return seen;
    yield* watchRun(seen.found, seen.process.pid, true);
    if (!seen.lacksStart) return seen;
    const at = yield* timeNow;
    const started = yield* recordStart(operation, id, { at, pid: seen.process.pid });
    return { ...seen, started };
  });

  const inspectContainer: EngineShape["inspectContainer"] = Effect.fn("Engine.inspectContainer")(
    function* (id) {
      const operation = "inspect container";
      const seen = yield* look(operation, id);
      const { found, process, started } = seen.lacksStart
        ? yield* tasks.withKey(id, lookLocked(operation, id))
        : seen;
      const { container, created } = found;
      const [oomKilled, oci, endpoint] = yield* Effect.all(
        [wasOomKilled(id), Records.spec.unpack(operation, container.spec), networks.endpointOf(id)],
        { concurrency: "unbounded" },
      );
      const status = statusOf(process, started !== null);
      const running = isLive(process);
      const { memory, cpu } = oci.linux.resources;
      return {
        id,
        name: created.name,
        image: created.image,
        labels: container.labels,
        state: {
          status,
          running,
          paused: status === "paused",
          oomKilled,
          exitCode:
            process?.status === TaskStatus.stopped
              ? process.exitCode
              : status === "exited"
                ? UNKNOWN_EXIT
                : 0,
          startedAt: started?.at ?? null,
          finishedAt: process?.status === TaskStatus.stopped ? isoOf(process.exitedAt) : null,
          rebooted: process === null && started !== null && started.bootId !== bootId,
          pid: running ? (process?.pid ?? 0) : 0,
          health: created.healthcheck === null ? null : probes.healthOf(id),
        },
        mounts: created.mounts,
        networks:
          created.network === null
            ? {}
            : {
                [created.network.name]: {
                  ipv4Address: endpoint?.ipv4 ?? "",
                  aliases: created.network.aliases,
                },
              },
        hostConfig: {
          memory: memory.limit,
          memorySwap: memory.swap,
          cpuPeriod: cpu.period,
          cpuQuota: cpu.quota,
          restartPolicy: created.restart === "always" ? "always" : "no",
        },
      } satisfies ContainerInspect;
    },
  );

  const listedState = (operation: string, id: string, started = false) =>
    taskOf(operation, id).pipe(
      Effect.map((process) => statusOf(process, started)),
      Effect.catchTags({
        EngineOffline: (error) =>
          error.containerId === id ? Effect.succeed("unknown" as const) : Effect.fail(error),
      }),
    );

  const listContainers: EngineShape["listContainers"] = Effect.fn("Engine.listContainers")(
    function* (labels = {}) {
      const operation = "list containers";
      const all = yield* owned(operation);
      return yield* Effect.forEach(
        Arr.filter(all, ({ container }) => carries(container.labels, labels)),
        ({ id, container, created }) =>
          Effect.map(
            listedState(operation, id, container.extensions[Records.STARTED] !== undefined),
            (state) =>
              ({
                id,
                name: created.name,
                image: created.image,
                state,
                labels: container.labels,
              }) as const,
          ),
        { concurrency: 8 },
      );
    },
  );

  /** What someone else's container, such as one that `ctr run` made, has mounted. */
  const foreignMounts = (operation: string, container: Container) =>
    Effect.map(Records.foreignSpec.unpack(operation, container.spec), ({ mounts = [] }) =>
      Arr.map(mounts, ({ type = "", source = "", options = [] }) => ({
        type: options.some((option) => option === "bind" || option === "rbind") ? "bind" : type,
        name: null,
        source,
        readOnly: options.includes("ro"),
      })),
    );

  /** Marks a volume that is mounted from another directory than the one there now, if that can be read. */
  const elsewhere = (operation: string, id: string) => (mount: LiveMounter["mounts"][number]) => {
    const { source, destination } = mount;
    if (mount.type !== "volume" || destination === undefined) {
      return Effect.succeed(mount);
    }
    return taskOf(operation, id).pipe(
      Effect.flatMap((process) =>
        process === null
          ? Effect.succeed(false)
          : volumes.isElsewhere(process.pid, { source, destination }),
      ),
      Effect.orElseSucceed(() => false),
      Effect.map((isElsewhere) => (isElsewhere ? { ...mount, isElsewhere } : mount)),
    );
  };

  const listLiveMounters: EngineShape["listLiveMounters"] = Effect.gen(function* () {
    const operation = "list containers";
    const all = yield* stored(operation);
    const mounters = yield* Effect.forEach(
      all,
      Effect.fnUntraced(function* (container) {
        if (isNode(container)) return [];
        const state = yield* listedState(operation, container.id);
        if (state === "created" || state === "exited") return [];
        const own = isMadeByEngine(container)
          ? (yield* readRecord(operation, container)).created
          : { name: container.id, mounts: yield* foreignMounts(operation, container) };
        const mounter: LiveMounter = {
          id: ContainerId.make(container.id),
          name: own.name,
          state,
          labels: container.labels,
          mounts: yield* Effect.forEach(own.mounts, elsewhere(operation, container.id), {
            concurrency: 1,
          }),
        };
        return [mounter];
      }),
      { concurrency: 8 },
    );
    return Arr.flatten(mounters);
  }).pipe(Effect.withSpan("Engine.listLiveMounters"));

  /** Its configured process with another command. */
  const commandOf = Effect.fnUntraced(function* (
    operation: string,
    { container }: Found,
    command: {
      readonly cmd: ReadonlyArray<string>;
      readonly workingDir?: string;
      readonly env?: ReadonlyArray<string>;
    },
  ) {
    const { process } = yield* Records.spec.unpack(operation, container.spec);
    return {
      ...process,
      args: command.cmd,
      env: OciSpec.mergeEnv(...process.env, ...(command.env ?? [])),
      cwd: command.workingDir ?? process.cwd,
    } satisfies OciSpec.Process;
  });

  const watchHealth = (
    found: Found,
    pid: number,
    options?: { readonly onlyIfMissing: boolean },
  ) => {
    const { id, created } = found;
    const plan = Healthcheck.planOf(created.healthcheck);
    if (plan === null) return Effect.void;
    const run = Effect.flatMap(commandOf("check health", found, { cmd: plan.command }), (process) =>
      execs.run("check health", id, process, "health"),
    );
    return Effect.asVoid(probes.watch({ id, pid, plan, run }, options));
  };

  const deleteTask = Effect.fnUntraced(function* (operation: string, id: string) {
    const deleted = connection.call(Tasks.Delete, { container_id: id }, askOf(operation, id));
    yield* deleted.pipe(
      // A shim that died fails the call until containerd has cleaned up after it.
      Bounded.retry({
        times: 8,
        while: (error) => error._tag === "EngineError",
        schedule: Schedule.spaced("250 millis"),
      }),
      Effect.asVoid,
      Effect.catchTags({ EngineNotFound: () => Effect.void }),
    );
  });

  const settingsOf = ({ console, output }: Records.Created): Consoles.Settings | null =>
    output === "file" ? null : { console, output };

  /** Frees the addresses and host ports of a container that ended. */
  const disconnectEnded = (operation: string, id: string) =>
    tasks.withKey(
      id,
      Effect.gen(function* () {
        const process = yield* taskOf(operation, id);
        if (!isLive(process)) yield* networks.disconnect(operation, id);
      }),
    );

  const endings = yield* FiberMap.make<string>();
  const watchRun = Effect.fnUntraced(function* (found: Found, pid: number, onlyIfMissing = false) {
    yield* watchHealth(found, pid, { onlyIfMissing });
    const operation = "disconnect container";
    const { id, created } = found;
    if (created.network === null) return;
    yield* ended(operation, id).pipe(
      Effect.andThen(
        disconnectEnded(operation, id).pipe(
          Loops.retry({
            while: (error) => error._tag === "EngineOffline",
            schedule: Schedule.spaced("1 second"),
          }),
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning("an ended container is still on its network", { id, error }),
      ),
      Background.run(endings, `${id}:${pid}`, { onlyIfMissing }),
    );
  });

  /** Writes what the container reads at its start, and opens the network it joins. */
  const prepareStart = Effect.fnUntraced(function* (operation: string, found: Found) {
    const { id, created, container } = found;
    const resolvConf =
      created.network === null ? "" : yield* networks.open(operation, created.network);
    const { hostname, linux } = yield* Records.spec.unpack(operation, container.spec);
    if (!linux.namespaces.some(({ type }) => type === "network")) return;
    yield* etc.write(operation, id, { hostname, resolvConf });
  });

  /** A task that was made while a disk was away has the directory below it, also once it is back. */
  const hasItsVolumes = ({ created }: Found, pid: number) =>
    Effect.forEach(
      created.mounts,
      ({ type, source, destination }) =>
        type === "volume" && destination !== undefined
          ? volumes.isElsewhere(pid, { source, destination })
          : Effect.succeed(false),
      { concurrency: 1 },
    ).pipe(
      Effect.map((elsewhere) => !elsewhere.includes(true)),
      Effect.orElseSucceed(() => false),
    );

  /** A container that was kept, or whose disk went away meanwhile, must not start on what is left. */
  const requireVolumes = (operation: string, { created }: Found) =>
    Effect.forEach(
      created.mounts,
      ({ type, name }) =>
        type === "volume" && name !== null
          ? volumes.locate(operation, name).pipe(
              // Its caller would take "not found" for a missing container.
              Effect.catchTags({
                EngineNotFound: (error) =>
                  EngineConflict.make({ operation, detail: error.message }),
              }),
            )
          : Effect.void,
      { concurrency: 1, discard: true },
    );

  const connect = Effect.fnUntraced(function* (operation: string, found: Found, pid: number) {
    const { id, created, container } = found;
    if (created.network === null) return;
    const { ipv4, ipv6 } = yield* networks.connect(
      operation,
      { id, pid, created },
      created.network,
    );
    const { hostname } = yield* Records.spec.unpack(operation, container.spec);
    yield* etc.writeAddresses(operation, id, hostname, ipv6 === null ? [ipv4] : [ipv4, ipv6]);
  });

  const createTask = Effect.fnUntraced(function* (operation: string, { id, created }: Found) {
    const rootfs = yield* snapshots.mounts(operation, id);
    const create = (io: {
      readonly stdin?: string;
      readonly stdout: string;
      readonly stderr: string;
    }) => connection.call(Tasks.Create, { container_id: id, rootfs, ...io }, askOf(operation, id));
    const settings = settingsOf(created);
    if (settings === null) {
      const uri = `file://${logPathOf(id)}`;
      return yield* create({ stdout: uri, stderr: uri });
    }
    return yield* consoles.starting(id, settings, ({ stdin, stdout, stderr }) =>
      create({ stdout, stderr, ...(created.console ? { stdin } : {}) }),
    );
  });

  const keepRunning = (operation: string, { id, created }: Found) =>
    created.restart === "always"
      ? Effect.asVoid(
          connection.call(
            Containers.Update,
            Restarts.relabelled(id, Restarts.WATCHED),
            askOf(operation, id),
          ),
        )
      : Effect.void;

  const letEnd = (operation: string, { id, created }: Found) =>
    created.restart === "always"
      ? Effect.asVoid(
          connection.call(
            Containers.Update,
            Restarts.relabelled(id, Restarts.UNWATCHED),
            askOf(operation, id),
          ),
        )
      : Effect.void;

  const recoverInBackground = (id: string, action: Effect.Effect<void, EngineFailure>) =>
    action.pipe(
      Loops.retry({
        while: (error) => error._tag === "EngineOffline",
        schedule: Schedule.spaced("1 second"),
      }),
      Effect.catchTags({ EngineNotFound: () => Effect.void }),
      Effect.catch((error) => Effect.logWarning("container recovery failed", { id, error })),
      Background.forkIn(owner),
    );

  const recoverStart = Effect.fnUntraced(function* (operation: string, found: Found, pid: number) {
    const { id } = found;
    let task = yield* taskOf(operation, id);
    if (task?.status === TaskStatus.created && task.pid === pid) {
      // The shim serializes Delete with Start and refuses to delete a running task.
      yield* connection.call(Tasks.Delete, { container_id: id }, askOf(operation, id)).pipe(
        Effect.catchIf(
          (error) => error._tag !== "EngineOffline",
          () => Effect.void,
        ),
      );
      task = yield* taskOf(operation, id);
    }
    if (task !== null && task.pid !== pid) return;
    if (isLive(task)) return yield* watchRun(found, pid, true);
    yield* networks.disconnect(operation, id);
  });

  const startContainer: EngineShape["startContainer"] = Effect.fn("Engine.startContainer")(
    function* (id, caller) {
      const operation = "start container";
      const ask = askOf(operation, id);
      yield* tasks.withKey(
        id,
        untilTaskIsFree(
          Effect.fnUntraced(function* (free) {
            const { found, process: before } = yield* lookLocked(operation, id);
            if (before !== null && isLive(before)) {
              return yield* keepRunning(operation, found);
            }
            const worker = isStepWorker(found.container);
            yield* requireVolumes(operation, found);
            const unfinished =
              before?.status === TaskStatus.created && (!worker || caller === "worker")
                ? before
                : null;
            const isAstray = unfinished !== null && !(yield* hasItsVolumes(found, unfinished.pid));
            if (isAstray) yield* recoverStart(operation, found, unfinished.pid);
            const created = isAstray ? null : unfinished;
            if (created === null) {
              const left = isAstray ? yield* taskOf(operation, id) : before;
              yield* free(operation, id, left, deleteTask(operation, id));
            }
            yield* prepareStart(operation, found);
            const { pid } = created ?? (yield* createTask(operation, found));
            const at = yield* Effect.gen(function* () {
              // Again, now that its mounts are made: they stay what they are from here on.
              yield* requireVolumes(operation, found);
              const settings = settingsOf(found.created);
              if (created !== null && settings !== null) yield* consoles.adopt(id, settings);
              yield* connect(operation, found, pid);
              const at = yield* timeNow;
              if (worker) yield* recordStart(operation, id, { at, pid });
              yield* startTask(connection, id, pid, ask);
              yield* watchRun(found, pid);
              return at;
            }).pipe(
              Effect.onError(() => {
                const retry = Effect.flatMap(find(operation, id), (current) =>
                  recoverStart(operation, current, pid),
                );
                return recoverStart(operation, found, pid).pipe(
                  Effect.catchTags({
                    EngineOffline: () => recoverInBackground(id, tasks.withKey(id, retry)),
                  }),
                  Effect.catch((error) =>
                    Effect.logWarning("could not clean up an interrupted start", { id, error }),
                  ),
                );
              }),
            );
            if (!worker) yield* recordStart(operation, id, { at, pid });
            yield* keepRunning(operation, found);
          }),
        ),
      );
    },
  );

  const signal = (operation: string, id: string, number: number) =>
    connection.call(Tasks.Kill, { container_id: id, signal: number }, askOf(operation, id)).pipe(
      Effect.asVoid,
      Effect.catchTags({
        EngineNotFound: () =>
          Effect.fail(
            EngineConflict.make({ operation, detail: `Container ${id} is not running.` }),
          ),
      }),
    );

  const ended = (operation: string, id: string) =>
    exitOf(connection, { container_id: id }, askOf(operation, id));

  const killContainer: EngineShape["killContainer"] = Effect.fn("Engine.killContainer")(function* (
    id,
    name = "KILL",
  ) {
    const operation = "kill container";
    const number = yield* Signals.parse(operation, name);
    yield* find(operation, id);
    yield* requireLive(operation, id);
    const sent = yield* Clock.currentTimeNanos;
    yield* signal(operation, id, number);
    yield* publish(id, "kill", { signal: String(number) }, sent);
  });

  const locateFreezer = Effect.fnUntraced(function* (operation: string, id: ContainerId) {
    const { container } = yield* find(operation, id);
    const { pid } = yield* requireLive(operation, id);
    const { linux } = yield* Records.spec.unpack(operation, container.spec);
    return yield* Freezer.locate(operation, { id, pid, cgroup: linux.cgroupsPath });
  });

  const freezerOf: EngineShape["freezerOf"] = Effect.fn("Engine.freezerOf")((id) =>
    locateFreezer("pause container", id),
  );
  const freeze: EngineShape["freeze"] = Effect.fn("Engine.freeze")((freezer) =>
    Effect.andThen(Freezer.freeze("pause container", freezer), publish(freezer.id, "pause")),
  );
  const thaw: EngineShape["thaw"] = Effect.fn("Engine.thaw")((freezer) =>
    Effect.flatMap(Freezer.thaw("unpause container", freezer), (runs) =>
      runs ? publish(freezer.id, "unpause") : Effect.void,
    ),
  );

  /** containerd only lets go of a run paused through it, by hand, when it resumes it itself. */
  const resume = Effect.fnUntraced(function* (operation: string, id: ContainerId) {
    const task = yield* containerdTask(operation, id);
    if (isPaused(task)) {
      yield* connection.call(Tasks.Resume, { container_id: id }, askOf(operation, id));
      return;
    }
    const freezer = yield* locateFreezer(operation, id);
    yield* thaw(freezer);
  });

  const killNow = Effect.fnUntraced(function* (operation: string, id: string) {
    yield* Effect.catchTags(signal(operation, id, Signals.SIGKILL), {
      EngineConflict: () => Effect.void,
    });
    yield* ended(operation, id).pipe(
      Effect.timeoutOrElse({
        duration: KILL_TIMEOUT,
        orElse: () =>
          EngineError.make({ operation, detail: `Container ${id} did not end after SIGKILL.` }),
      }),
    );
  });

  const stopContainer: EngineShape["stopContainer"] = Effect.fn("Engine.stopContainer")(function* (
    id,
    { timeoutSeconds = STOP_TIMEOUT_SECONDS } = {},
  ) {
    const operation = "stop container";
    const found = yield* find(operation, id);
    const { created } = found;
    yield* letEnd(operation, found);
    const process = yield* taskOf(operation, id);
    if (!isLive(process)) return;
    const number = yield* Signals.parse(operation, created.stopSignal);
    const sent = yield* Clock.currentTimeNanos;
    yield* Effect.catchTags(signal(operation, id, number), { EngineConflict: () => Effect.void });
    yield* publish(id, "kill", { signal: String(number) }, sent);
    if (isPaused(process)) yield* resume(operation, id);
    yield* ended(operation, id).pipe(
      Effect.asVoid,
      Effect.timeoutOrElse({
        duration: Duration.seconds(timeoutSeconds),
        orElse: () =>
          Effect.andThen(
            publish(id, "kill", { signal: String(Signals.SIGKILL) }),
            killNow(operation, id),
          ),
      }),
    );
    yield* disconnectEnded(operation, id);
    yield* publish(id, "stop");
  });

  const removeContainer: EngineShape["removeContainer"] = Effect.fn("Engine.removeContainer")(
    function* (id, { force = false } = {}) {
      const operation = "remove container";
      yield* tasks.withKey(
        id,
        Effect.gen(function* () {
          const found = yield* find(operation, id);
          const { created } = found;
          const process = yield* taskOf(operation, id);
          if (force || !isLive(process)) yield* letEnd(operation, found);
          if (isLive(process)) {
            if (!force) {
              return yield* EngineConflict.make({
                operation,
                detail: `Container ${id} is running. Stop it first.`,
              });
            }
            yield* killNow(operation, id);
          }
          yield* probes.forget(id);
          yield* deleteTask(operation, id);
          yield* networks.disconnect(operation, id);
          yield* consoles.remove(id);
          yield* snapshots.remove(operation, id, created.projectId);
          yield* Effect.forEach(created.views, (key) => snapshots.removeView(operation, key), {
            concurrency: 1,
            discard: true,
          });
          yield* logTargets
            .remove(id)
            .pipe(
              Effect.mapError(({ message }) => EngineError.make({ operation, detail: message })),
            );
          yield* logs.remove(id);
          yield* etc.remove(operation, id);
          yield* connection.call(Containers.Delete, { id }, askOf(operation, id));
          masks.delete(id);
        }),
      );
    },
  );

  const updateContainer: EngineShape["updateContainer"] = Effect.fn("Engine.updateContainer")(
    function* (id, limits: LiveResourceUpdate) {
      const operation = "update container";
      const ask = askOf(operation, id);
      yield* tasks.withKey(
        id,
        Effect.gen(function* () {
          const { container } = yield* find(operation, id);
          const oci = yield* Records.spec.unpack(operation, container.spec);
          const wanted = OciSpec.resourcesOf(Policy.limitsOf(limits));
          const process = yield* taskOf(operation, id);
          if (isLive(process)) {
            const resources = yield* Records.resources.pack(operation, wanted);
            yield* connection.call(Tasks.Update, { container_id: id, resources }, ask);
          }
          const spec = yield* Records.spec.pack(operation, {
            ...oci,
            linux: { ...oci.linux, resources: { ...oci.linux.resources, ...wanted } },
          });
          yield* connection.call(
            Containers.Update,
            { container: { id, spec }, update_mask: { paths: ["spec"] } },
            ask,
          );
        }),
      );
    },
  );

  const waitContainer: EngineShape["waitContainer"] = Effect.fn("Engine.waitContainer")(
    function* (id) {
      const operation = "wait container";
      yield* find(operation, id);
      const process = yield* taskOf(operation, id);
      if (!isLive(process)) {
        const { state } = yield* inspectContainer(id);
        return { exitCode: state.exitCode };
      }
      const exitCode = yield* ended(operation, id);
      yield* disconnectEnded(operation, id);
      return { exitCode };
    },
  );

  const pauseContainer: EngineShape["pauseContainer"] = Effect.fn("Engine.pauseContainer")(
    function* (id) {
      const operation = "pause container";
      yield* find(operation, id);
      const process = yield* requireLive(operation, id);
      if (isPaused(process)) {
        return yield* EngineConflict.make({
          operation,
          detail: `Container ${id} is already paused.`,
        });
      }
      const freezer = yield* freezerOf(id);
      yield* freeze(freezer);
    },
  );

  const unpauseContainer: EngineShape["unpauseContainer"] = Effect.fn("Engine.unpauseContainer")(
    function* (id) {
      const operation = "unpause container";
      yield* find(operation, id);
      const process = yield* requireLive(operation, id);
      if (!isPaused(process)) {
        return yield* EngineConflict.make({ operation, detail: `Container ${id} is not paused.` });
      }
      yield* resume(operation, id);
    },
  );

  const stats: EngineShape["stats"] = Effect.fn("Engine.stats")(function* (id) {
    const operation = "stats";
    yield* find(operation, id);
    const target = { cgroupPath: Cgroups.containerPath(id), veth: Names.vethOf(installation, id) };
    const { cpu, memory, pids, traffic } = yield* metrics.read(target).pipe(
      Effect.catchTags({
        CgroupNotFound: () =>
          EngineConflict.make({ operation, detail: `Container ${id} is not running.` }),
      }),
    );
    return {
      networks: { rxBytes: traffic?.rxBytes ?? 0, txBytes: traffic?.txBytes ?? 0 },
      cpuUsageNanos: (cpu?.usageUsec ?? 0) * 1000,
      memoryBytes: memory.workingSet ?? memory.current ?? 0,
      pids: pids.current ?? 0,
    };
  });

  const traffic: EngineShape["traffic"] = (id) => metrics.traffic(Names.vethOf(installation, id));

  const attach: EngineShape["attach"] = Effect.fn("Engine.attach")(function* (id) {
    const operation = "attach";
    return yield* tasks.withKey(
      id,
      Effect.gen(function* () {
        const { created } = yield* find(operation, id);
        const settings = settingsOf(created);
        if (settings === null) {
          return yield* EngineConflict.make({
            operation,
            detail: `Container ${id} writes to a file. Read its logs instead.`,
          });
        }
        const process = yield* taskOf(operation, id);
        return yield* consoles.attach(id, { ...settings, isLive: isLive(process) });
      }),
    );
  });

  const fileLines = (id: string, { tail }: LogOptions) =>
    fs.readFileString(logPathOf(id)).pipe(
      JsonFile.orWhenMissing(""),
      Effect.mapBoth({
        onSuccess: (text) =>
          Arr.map(LogFiles.linesOf(text, tail), (line): RawChunk => ({
            stream: "stdout",
            chunk: encoder.encode(line),
          })),
        onFailure: (error) => EngineError.make({ operation: "logs", detail: error.message }),
      }),
    );

  /** Reads a live container's output again after a restart, for a follower that came first. */
  const readOn = Effect.fnUntraced(function* (operation: string, id: string) {
    const { found, process } = yield* lookLocked(operation, id);
    const settings = settingsOf(found.created);
    if (isLive(process) && settings !== null) yield* consoles.adopt(id, settings);
  });

  const readLogs: EngineShape["logs"] = (id, given = {}) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const operation = "logs";
        const { created } = yield* find(operation, id);
        if (created.output === "streamed") return Stream.empty;
        const mask = yield* maskOf(operation, id);
        if (created.output === "file") {
          return Masking.masked(mask, Stream.fromIterableEffect(fileLines(id, given))).output;
        }
        const process = yield* taskOf(operation, id);
        if (!isLive(process)) yield* consoles.settled(id);
        else if (given.follow === true) yield* tasks.withKey(id, readOn(operation, id));
        // Covers what was written before a value was a secret.
        return Masking.masked(mask, logs.read(id, given)).output;
      }),
    );

  const maskText: EngineShape["maskText"] = (id) =>
    Effect.map(maskOf("mask text", id), (mask) => mask.text);

  const exec: EngineShape["exec"] = Effect.fn("Engine.exec")(function* (id, command) {
    const operation = "exec";
    const found = yield* find(operation, id);
    const task = yield* requireLive(operation, id);
    if (isPaused(task)) {
      return yield* EngineConflict.make({ operation, detail: `Container ${id} is paused.` });
    }
    const process = yield* commandOf(operation, found, command);
    const running = yield* execs.run(operation, id, process);
    return {
      output: running.output,
      inspect: Effect.map(running.exited, (exitCode) => ({
        running: exitCode === null,
        pid: running.pid,
        exitCode,
      })),
    };
  });

  const adopt = Effect.fnUntraced(function* (operation: string, id: string) {
    const { found, process } = yield* lookLocked(operation, id);
    if (process === null || !isLive(process)) return;
    if (!Restarts.isWatched(found.container.labels)) yield* keepRunning(operation, found);
    const settings = settingsOf(found.created);
    if (settings !== null) yield* consoles.adopt(id, settings);
  });

  const targetOf = ({ id, container, created }: Found) =>
    created.output === "streamed" ? Option.none() : LogTargets.ofContainer(id, container.labels);

  const repairLogTarget = Effect.fnUntraced(function* (operation: string, id: string) {
    const found = yield* find(operation, id);
    const target = targetOf(found);
    if (Option.isSome(target) && !(yield* logTargets.has(id))) {
      yield* logTargets.write(target.value);
    }
  });

  yield* logTargets.prepare.pipe(
    Effect.catch((error) => Effect.logWarning("log shippers will miss every log", error)),
  );
  yield* Effect.gen(function* () {
    const operation = "log targets";
    const all = yield* creating.use(
      Effect.tap(owned(operation), (found) =>
        logTargets.keepOnly(new Set(Arr.map(found, ({ id }) => id))),
      ),
    );
    yield* Effect.forEach(
      all,
      ({ id }) =>
        tasks
          .withKey(id, repairLogTarget(operation, id))
          .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void })),
      { concurrency: 1, discard: true },
    );
  }).pipe(
    Loops.retry({
      while: (error) => error._tag === "EngineOffline",
      schedule: Schedule.spaced("1 second"),
    }),
    Effect.catch((error) => Effect.logWarning("log shippers may miss some logs", error)),
    Background.forkScoped,
  );

  /** Takes over the containers an earlier alloco left running. */
  yield* Effect.gen(function* () {
    const operation = "adopt containers";
    const all = yield* owned(operation);
    const attached = yield* networks.attached;
    for (const id of attached) yield* recoverInBackground(id, disconnectEnded(operation, id));
    for (const { id } of all)
      yield* recoverInBackground(id, tasks.withKey(id, adopt(operation, id)));
  }).pipe(
    Loops.retry({
      while: (error) => error._tag === "EngineOffline",
      schedule: Schedule.spaced("1 second"),
    }),
    Effect.tapError((error) => Effect.logWarning("running containers were not adopted", error)),
    Effect.ignore,
    Background.forkScoped,
  );

  /** Keeps the logs that containerd writes itself within bounds: it only ever appends to them. */
  const boundFileLogs = Effect.gen(function* () {
    const all = yield* owned("logs");
    yield* Effect.forEach(
      Arr.filter(all, ({ created }) => created.output === "file"),
      ({ id }) => LogFiles.bound(fs, logPathOf(id), LOG_LIMIT_BYTES),
      { concurrency: 1, discard: true },
    );
  });
  yield* boundFileLogs.pipe(
    Effect.catch((error) => Effect.logWarning("a container's log was not shortened", error)),
    Effect.delay("1 minute"),
    Loops.forever,
    Background.forkScoped,
  );

  return {
    installation,
    ping,
    info,
    events,
    createNetwork: networks.createNetwork,
    inspectNetwork: networks.inspectNetwork,
    listNetworks: networks.listNetworks,
    removeNetwork: networks.removeNetwork,
    createVolume: volumes.createVolume,
    inspectVolume: volumes.inspectVolume,
    listVolumes: volumes.listVolumes,
    removeVolume: volumes.removeVolume,
    pullImage: images.pullImage,
    resolveImage,
    inspectImage: images.inspectImage,
    loadImage: images.loadImage,
    removeImage: images.removeImage,
    listImages: images.listImages,
    listImageTags: images.listImageTags,
    createContainer: fenced("Engine.createContainer", createContainer),
    inspectContainer,
    listContainers,
    listLiveMounters,
    startContainer: fenced("Engine.startContainer", startContainer),
    stopContainer: fenced("Engine.stopContainer", stopContainer),
    killContainer,
    freezerOf,
    freeze,
    thaw,
    pauseContainer,
    unpauseContainer,
    removeContainer: fenced("Engine.removeContainer", removeContainer),
    updateContainer,
    waitContainer,
    stats,
    traffic,
    logs: readLogs,
    attach,
    maskText,
    exec,
  } satisfies EngineShape;
});
