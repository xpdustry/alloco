import { FileMode } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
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
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { NodeArchitecture } from "../../host/Architecture.ts";
import { Host } from "../../host/Host.ts";
import * as Native from "../../host/Native.ts";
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
  failedAs,
} from "../EngineErrors.ts";
import {
  ContainerId,
  type ContainerInspect,
  type ContainerSummary,
  type EngineShape,
  type LiveMounter,
  type RawChunk,
} from "../EngineTypes.ts";
import * as KnownSecrets from "../KnownSecrets.ts";
import { carries, isOwned, isStepWorker, Label, type Labels } from "../Labels.ts";
import * as Masking from "../Masking.ts";
import * as AppArmor from "./AppArmor.ts";
import * as Consoles from "./Consoles.ts";
import * as Create from "./ContainerdCreate.ts";
import * as Events from "./ContainerdEvents.ts";
import * as Api from "./ContainerdMessages.ts";
import * as Restarts from "./ContainerdRestarts.ts";
import * as Volumes from "./ContainerdVolumes.ts";
import * as Records from "./ContainerExtensionCodecs.ts";
import * as EtcFiles from "./EtcFiles.ts";
import * as Execs from "./Execs.ts";
import * as Freezer from "./Freezer.ts";
import { aboutContainer, type Connection } from "./Grpc.ts";
import * as Healthcheck from "./Healthcheck.ts";
import * as HostFacts from "./HostFacts.ts";
import * as Images from "./Images.ts";
import * as JsonFile from "./JsonFile.ts";
import * as Logs from "./Logs.ts";
import * as LogTargets from "./LogTargets.ts";
import * as Networks from "./Networks.ts";
import * as OciSpec from "./OciSpec.ts";
import * as Probes from "./Probes.ts";
import * as Registry from "./Registry.ts";
import * as Signals from "./Signals.ts";
import * as Snapshots from "./Snapshots.ts";
import * as Tasks from "./Tasks.ts";

const STOP_TIMEOUT_SECONDS = 10;
const EXECUTABLE = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});
const { TaskStatus } = Api;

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

/**
 * The init as a file on the host, where runc looks for it: alloco's own may be in its image. Named
 * after its content, so a container keeps the one it was made with.
 */
const installInit = Effect.fnUntraced(
  function* (fs: FileSystem.FileSystem, { engineDir, initPath }: Options) {
    const bytes = yield* fs.readFile(initPath);
    const path = `${engineDir}/bin/init-${Crypto.sha256Hex(bytes).slice(0, 16)}`;
    if (yield* fs.exists(path)) return path;
    yield* fs.makeDirectory(`${engineDir}/bin`, { recursive: true, mode: JsonFile.PRIVATE_DIR });
    yield* fs.writeFile(`${path}.next`, bytes);
    yield* fs.chmod(`${path}.next`, EXECUTABLE);
    yield* fs.rename(`${path}.next`, path);
    return path;
  },
  Effect.mapError(failedAs("install the init")),
);

interface Found {
  readonly id: ContainerId;
  readonly container: Api.Container;
  readonly created: Records.Created;
}

const isoOf = (time: Api.Timestamp | undefined): string | null =>
  time === undefined || time.seconds <= 0
    ? null
    : DateTime.formatIso(DateTime.makeUnsafe(time.seconds * 1000 + Math.floor(time.nanos / 1e6)));

const isPaused = (process: Tasks.Process | null) =>
  process?.status === TaskStatus.paused || process?.status === TaskStatus.pausing;
type Live = Tasks.Process & {
  readonly status: Exclude<
    Tasks.Process["status"],
    typeof TaskStatus.created | typeof TaskStatus.stopped
  >;
};
const isLive = (process: Tasks.Process | null): process is Live =>
  process?.status === TaskStatus.running || isPaused(process);

/** containerd has no record of a container that never ran a task. */
const statusOf = (
  process: Tasks.Process | null,
  hasStarted: boolean,
): Exclude<ContainerSummary["state"], "unknown"> => {
  if (isPaused(process)) return "paused";
  if (isLive(process)) return "running";
  return process?.status === TaskStatus.stopped || (process === null && hasStarted)
    ? "exited"
    : "created";
};

const attributesOf = ({ container, created }: Found): Labels => ({
  ...container.labels,
  name: created.name,
  image: created.image,
});

const isMadeByEngine = ({ extensions }: Api.Container) => extensions[Records.CREATED] !== undefined;
/** The node, or a command an operator runs in its image: both mount every volume's directory. */
const isNode = ({ extensions, labels }: Api.Container) =>
  extensions[Records.SELF] !== undefined || labels[Label.tool] !== undefined;

/** What runc says when the image lacks the program or the directory, or its user may not use it. */
const UNRUNNABLE =
  /exec: ".*": |exec .*: (?:no such file or directory|permission denied|exec format error)|chdir to cwd /u;

const whileOffline = {
  while: (error: { readonly _tag: string }) => error._tag === "EngineOffline",
  schedule: Schedule.spaced("1 second"),
};
const inOrder = { concurrency: 1, discard: true } as const;

/** For calls that name nothing containerd could miss or refuse. */
const onlyOffline = <A, R>(call: Effect.Effect<A, EngineFailure, R>) =>
  Effect.catchTags(call, {
    EngineNotFound: (error) => Effect.die(error),
    EngineConflict: (error) => Effect.die(error),
    EngineBadRequest: (error) => Effect.die(error),
  });

export const make = Effect.fn("ContainerdEngine.make")(function* <E, R>(
  options: Options,
  connecting: Effect.Effect<Connection, E, R>,
) {
  const connection = yield* connecting;
  const { installation, engineDir, stateDir, onlyRemoves = false } = options;
  const owner = yield* Effect.scope;
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  const metrics = yield* CgroupMetrics;
  const runtime = yield* NetworkRuntime;
  const knownSecrets = yield* KnownSecrets.KnownSecrets;
  const architecture = yield* NodeArchitecture;
  const libc = yield* Effect.mapError(Native.loadContainers, (detail) =>
    EngineError.make({ operation: "load libc", detail }),
  );
  const lsm = onlyRemoves ? "none" : yield* AppArmor.load;
  const initPath = onlyRemoves ? options.initPath : yield* installInit(fs, options);
  const bootId = yield* HostFacts.bootId(fs);
  const { resolveImage } = yield* Registry.make;
  const images = Images.make({ connection, architecture, resolveImage });
  const snapshots = Snapshots.makeLimited({ connection, libc, host, fs, link: `${stateDir}/s` });
  const logs = Logs.make({ fs, dir: `${engineDir}/logs` });
  const logTargets = LogTargets.make(fs, engineDir);
  const etc = EtcFiles.make(fs, `${stateDir}/etc`);
  const networks = Networks.make({ fs, dir: `${engineDir}/networks`, installation, runtime });
  const tasks = Tasks.make(connection);
  const creating = yield* Lease.mutex(LockOrder.Locks.containerCreate);
  /** Held by whoever changes the task of a container. */
  const changing = Lease.keyed(LockOrder.Locks.containerTask);
  const local = yield* PubSub.unbounded<Events.Seen>();
  const logPathOf = (id: string) => Logs.outputOf(engineDir, id);

  const publish = Effect.fnUntraced(function* (
    id: string,
    action: string,
    attributes: Labels = {},
    since?: bigint,
  ) {
    const timeNano = since ?? (yield* Clock.currentTimeNanos);
    yield* PubSub.publish(local, { id, action, attributes, timeNano });
  });

  const describe = (operation: string, container: Api.Container) =>
    Effect.map(
      Records.created.unpack(operation, container.extensions[Records.CREATED]),
      (created): Found => ({ id: ContainerId.make(container.id), container, created }),
    );

  const find = Effect.fnUntraced(function* (operation: string, id: string) {
    const ask = aboutContainer(operation, id);
    const { container } = yield* connection.call(Api.Containers.Get, { id }, ask);
    if (container !== undefined && isOwned("container", installation, container.labels)) {
      return yield* describe(operation, container);
    }
    return yield* EngineNotFound.make({ operation, kind: "container", id });
  });

  /** Other installations' and other people's too. */
  const stored = (operation: string) =>
    connection.stream(Api.Containers.ListStream, {}, { operation }).pipe(
      Stream.runCollect,
      Effect.map((answers) => answers.flatMap(({ container }) => container ?? [])),
    );

  const everyContainer = (operation: string) =>
    Effect.flatMap(stored(operation), (all) =>
      Effect.forEach(Arr.filter(all, isMadeByEngine), (each) => describe(operation, each), {
        concurrency: 1,
      }),
    );
  const owned = (operation: string) =>
    Effect.map(
      everyContainer(operation),
      Arr.filter(({ container }) => isOwned("container", installation, container.labels)),
    );

  const masks = new Map<string, Masking.Mask>();
  /** One for as long as the container exists, so that it learns every value its server ever has. */
  const maskOf = Effect.fnUntraced(function* (operation: string, id: string) {
    const known = masks.get(id);
    if (known !== undefined) return known;
    const { container, created } = yield* find(operation, id);
    const started = Arr.map(created.secrets ?? [], (secret) => Redacted.make(secret));
    const made = yield* KnownSecrets.maskOf(knownSecrets, container.labels, started);
    const mask = masks.get(id) ?? made;
    masks.set(id, mask);
    return mask;
  });

  const consoles = Consoles.make({ libc, fs, dir: `${stateDir}/io`, logs, maskOf, owner });
  const execs = Execs.make({ connection, tasks, consoles, owner });
  const volumes = Volumes.make({
    fs,
    dir: `${engineDir}/volumes`,
    installation,
    userOf: (name) =>
      Effect.map(owned("remove volume"), (all) =>
        Option.fromNullishOr(
          all.find(({ created }) => created.mounts.some((mount) => mount.name === name))?.id,
        ),
      ),
  });

  /** Its process, running or ended; `null` before its first start and after a reboot. */
  const taskOf = Effect.fnUntraced(function* (operation: string, id: string) {
    const process = yield* tasks.find(operation, id);
    if (!isLive(process)) return process;
    // containerd does not notice who else freezes and thaws the cgroup.
    const status = Freezer.isFrozen(process.pid) ? TaskStatus.paused : TaskStatus.running;
    return { ...process, status };
  });

  const runs = (operation: string, id: string) => Effect.map(taskOf(operation, id), isLive);

  const requireLive = Effect.fnUntraced(function* (operation: string, id: string) {
    const process = yield* taskOf(operation, id);
    if (isLive(process)) return process;
    return yield* EngineConflict.make({ operation, detail: `Container ${id} is not running.` });
  });

  const probes = yield* Probes.make({
    livenessOf: (id, pid) =>
      Effect.map(taskOf("check health", id), (process) => {
        if (process?.pid !== pid || !isLive(process)) return "ended";
        return isPaused(process) ? "paused" : "running";
      }),
    changed: (id, health) => publish(id, `health_status: ${health}`),
  });

  const info: EngineShape["info"] = Effect.gen(function* () {
    return {
      ...(yield* HostFacts.capacity(fs)),
      serverVersion: yield* HostFacts.version(connection),
      lsm,
      forwardingRefused: yield* runtime.forwardingRefused,
    };
  }).pipe(onlyOffline, Effect.withSpan("Engine.info"));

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
    const extensions = { [Records.STARTED]: yield* Records.started.pack(operation, start) };
    const update_mask = { paths: [`extensions.${Records.STARTED}`] };
    const request = { container: { id, extensions }, update_mask };
    yield* connection.call(Api.Containers.Update, request, aboutContainer(operation, id));
    return start;
  });

  const look = Effect.fnUntraced(function* (operation: string, id: string) {
    const [found, process] = yield* Effect.all([find(operation, id), taskOf(operation, id)], {
      concurrency: "unbounded",
    });
    const recorded = found.container.extensions[Records.STARTED];
    const started =
      recorded === undefined ? null : yield* Records.started.unpack(operation, recorded);
    const isRecorded = started?.bootId === bootId && started.pid === process?.pid;
    return { found, process, started, lacksStart: isLive(process) && !isRecorded };
  });

  /**
   * As `look`, by a holder of the container's lock: a live one is watched, and its start recorded.
   * The record is missing when alloco crashed right after the start, or when containerd's restart
   * monitor made it.
   */
  const lookLocked = Effect.fnUntraced(function* (operation: string, id: string) {
    const seen = yield* look(operation, id);
    const { process } = seen;
    if (!isLive(process)) return seen;
    yield* watchRun(seen.found, process.pid, true);
    if (!seen.lacksStart) return seen;
    const started = yield* recordStart(operation, id, { at: yield* timeNow, pid: process.pid });
    return { ...seen, started };
  });

  const inspectContainer: EngineShape["inspectContainer"] = Effect.fn("Engine.inspectContainer")(
    function* (id) {
      const operation = "inspect container";
      const seen = yield* look(operation, id);
      const { found, process, started } = seen.lacksStart
        ? yield* changing.withKey(id, lookLocked(operation, id))
        : seen;
      const { container, created } = found;
      const oci = yield* Records.spec.unpack(operation, container.spec);
      const endpoint = (yield* networks.endpoints).find((each) => each.container === id);
      const { memory, cpu } = oci.linux.resources;
      const status = statusOf(process, started !== null);
      const running = isLive(process);
      const end = process?.status === TaskStatus.stopped ? process : null;
      return {
        id,
        name: created.name,
        image: created.image,
        labels: container.labels,
        state: {
          status,
          running,
          paused: status === "paused",
          oomKilled: yield* wasOomKilled(id),
          exitCode: status === "exited" ? (end?.exitCode ?? Tasks.UNKNOWN_EXIT) : 0,
          startedAt: started?.at ?? null,
          finishedAt: isoOf(end?.exitedAt),
          rebooted: process === null && started !== null && started.bootId !== bootId,
          pid: running ? process.pid : 0,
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

  const listedState = (operation: string, { id, extensions }: Api.Container) =>
    taskOf(operation, id).pipe(
      Effect.map((process) => statusOf(process, extensions[Records.STARTED] !== undefined)),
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
        ({ id, container, created: { name, image } }) =>
          Effect.map(listedState(operation, container), (state) => ({
            id,
            name,
            image,
            state,
            labels: container.labels,
          })),
        { concurrency: 8 },
      );
    },
  );

  /** What someone else's container, such as one that `ctr run` made, has mounted. */
  const foreignMounts = (operation: string, container: Api.Container) =>
    Effect.map(Records.foreignSpec.unpack(operation, container.spec), ({ mounts = [] }) =>
      Arr.map(mounts, ({ type = "", source = "", options: flags = [] }) => ({
        type: flags.some((flag) => flag === "bind" || flag === "rbind") ? "bind" : type,
        name: null,
        source,
        readOnly: flags.includes("ro"),
      })),
    );

  const listLiveMounters: EngineShape["listLiveMounters"] = Effect.gen(function* () {
    const operation = "list containers";
    const mounterOf = Effect.fnUntraced(function* (container: Api.Container) {
      const state = yield* listedState(operation, container);
      if (state === "created" || state === "exited") return [];
      const { name, mounts } = isMadeByEngine(container)
        ? (yield* describe(operation, container)).created
        : { name: container.id, mounts: yield* foreignMounts(operation, container) };
      const { labels } = container;
      const mounter: LiveMounter = {
        id: ContainerId.make(container.id),
        name,
        state,
        labels,
        mounts,
      };
      return [mounter];
    });
    const all = yield* stored(operation);
    const others = Arr.filter(all, (container) => !isNode(container));
    return yield* Effect.map(Effect.forEach(others, mounterOf, { concurrency: 8 }), Arr.flatten);
  }).pipe(Effect.withSpan("Engine.listLiveMounters"));

  /** Its configured process with another command. */
  const commandOf = Effect.fnUntraced(function* (
    operation: string,
    { container }: Found,
    command: Parameters<EngineShape["exec"]>[1],
  ) {
    const { process } = yield* Records.spec.unpack(operation, container.spec);
    return {
      ...process,
      args: command.cmd,
      env: OciSpec.mergeEnv(...process.env, ...(command.env ?? [])),
      cwd: command.workingDir ?? process.cwd,
    };
  });

  /** Frees the addresses and host ports of a container that ended. */
  const disconnectEnded = (operation: string, id: string) =>
    changing.withKey(
      id,
      Effect.flatMap(taskOf(operation, id), (process) =>
        isLive(process) ? Effect.void : networks.disconnect(operation, id),
      ),
    );

  const endings = yield* FiberMap.make<string>();
  /** Checks the health of a run, and disconnects the container after its end. */
  const watchRun = Effect.fnUntraced(function* (found: Found, pid: number, onlyIfMissing = false) {
    const { id, created } = found;
    const plan = Healthcheck.planOf(created.healthcheck);
    if (plan !== null) {
      const run = Effect.flatMap(
        commandOf("check health", found, { cmd: plan.command }),
        (process) => execs.check(id, process, plan.timeout),
      );
      yield* probes.watch({ id, pid, plan, run }, { onlyIfMissing });
    }
    if (created.network === null) return;
    const operation = "disconnect container";
    yield* tasks.exit(operation, id).pipe(
      Effect.andThen(disconnectEnded(operation, id).pipe(Loops.retry(whileOffline))),
      Effect.catch((error) =>
        Effect.logWarning("an ended container is still on its network", { id, error }),
      ),
      Background.run(endings, `${id}:${pid}`, { onlyIfMissing }),
    );
  });

  const settingsOf = ({ console, output }: Records.Created): Consoles.Settings | null =>
    output === "file" ? null : { console, output };

  const createTask = Effect.fnUntraced(function* (operation: string, { id, created }: Found) {
    const rootfs = yield* snapshots.mounts(operation, id);
    const create = (io: { stdin?: string; stdout: string; stderr: string }) =>
      connection.call(
        Api.Tasks.Create,
        { container_id: id, rootfs, ...io },
        aboutContainer(operation, id),
      );
    const settings = settingsOf(created);
    if (settings === null) {
      const uri = `file://${logPathOf(id)}`;
      return yield* create({ stdout: uri, stderr: uri });
    }
    return yield* consoles.starting(id, settings, ({ stdin, ...outputs }) =>
      create(created.console ? { ...outputs, stdin } : outputs),
    );
  });

  /** Has containerd start the container again when it ends, or no more, if it does so at all. */
  const letRestart = (operation: string, { id, created }: Found, isWanted: boolean) =>
    created.restart === "always"
      ? Restarts.relabel(
          connection,
          operation,
          id,
          isWanted ? Restarts.WATCHED : Restarts.UNWATCHED,
        )
      : Effect.void;

  const recoverInBackground = (id: string, action: Effect.Effect<void, EngineFailure>) =>
    action.pipe(
      Loops.retry(whileOffline),
      Effect.catchTags({ EngineNotFound: () => Effect.void }),
      Effect.catch((error) => Effect.logWarning("container recovery failed", { id, error })),
      Background.forkIn(owner),
    );

  /** After a start that failed part way: keeps a process that runs, and frees all of any other. */
  const undoStart = Effect.fnUntraced(function* (operation: string, found: Found, pid: number) {
    const { id } = found;
    let task = yield* taskOf(operation, id);
    if (task?.status === TaskStatus.created && task.pid === pid) {
      // The shim serializes Delete with Start and refuses to delete a running task.
      const ask = aboutContainer(operation, id);
      yield* Effect.catchIf(
        connection.call(Api.Tasks.Delete, { container_id: id }, ask),
        (error) => error._tag !== "EngineOffline",
        () => Effect.void,
      );
      task = yield* taskOf(operation, id);
    }
    if (task !== null && task.pid !== pid) return;
    if (isLive(task)) return yield* watchRun(found, pid, true);
    yield* networks.disconnect(operation, id);
  });

  /** Starts the created process `pid` on its network. Answers when, to record. */
  const startCreated = Effect.fnUntraced(function* (
    operation: string,
    found: Found,
    hostname: string,
    pid: number,
  ) {
    const { id, created } = found;
    if (created.network !== null) {
      const { ipv4, ipv6 } = yield* networks.connect(
        operation,
        { id, pid, created },
        created.network,
      );
      yield* etc.writeAddresses(id, hostname, ipv6 === null ? [ipv4] : [ipv4, ipv6]);
    }
    const start = { at: yield* timeNow, pid };
    // Its runner must know that a worker may have begun, whatever fails from here on.
    if (isStepWorker(found.container)) yield* recordStart(operation, id, start);
    yield* tasks.start(operation, id, pid);
    yield* watchRun(found, pid);
    return start;
  });

  const startContainer: EngineShape["startContainer"] = Effect.fn("Engine.startContainer")(
    function* (id, caller) {
      const operation = "start container";
      const start = Effect.gen(function* () {
        const { found, process } = yield* lookLocked(operation, id);
        if (isLive(process)) return yield* letRestart(operation, found, true);
        const { created, container } = found;
        // Only its runner may go on with a worker that another start left created.
        const isMine = caller === "worker" || !isStepWorker(container);
        const left = process?.status === TaskStatus.created && isMine ? process : null;
        if (left === null) yield* tasks.replace(operation, id, process);
        const { hostname, linux } = yield* Records.spec.unpack(operation, container.spec);
        const resolvConf =
          created.network === null ? "" : yield* networks.open(operation, created.network.name);
        if (linux.namespaces.some(({ type }) => type === "network")) {
          yield* etc.write(id, hostname, resolvConf);
        }
        const settings = settingsOf(created);
        const { pid } = left ?? (yield* createTask(operation, found));
        const started = yield* Effect.gen(function* () {
          if (left !== null && settings !== null) yield* consoles.adopt(id, settings);
          return yield* startCreated(operation, found, hostname, pid);
        }).pipe(
          Effect.onError(() =>
            undoStart(operation, found, pid).pipe(
              Effect.catchTags({
                EngineOffline: () =>
                  recoverInBackground(
                    id,
                    changing.withKey(
                      id,
                      Effect.flatMap(find(operation, id), (now) => undoStart(operation, now, pid)),
                    ),
                  ),
              }),
              Effect.catch((error) =>
                Effect.logWarning("could not clean up an interrupted start", { id, error }),
              ),
            ),
          ),
        );
        if (!isStepWorker(container)) yield* recordStart(operation, id, started);
        yield* letRestart(operation, found, true);
      });
      yield* changing.withKey(id, Tasks.retryingRaces(start));
    },
  );

  const killContainer: EngineShape["killContainer"] = Effect.fn("Engine.killContainer")(function* (
    id,
    name = "KILL",
  ) {
    const operation = "kill container";
    const signal = yield* Signals.parse(operation, name);
    yield* find(operation, id);
    yield* requireLive(operation, id);
    const sent = yield* Clock.currentTimeNanos;
    yield* Effect.catchTags(tasks.signal(operation, id, signal), {
      EngineNotFound: () =>
        EngineConflict.make({ operation, detail: `Container ${id} is not running.` }),
    });
    yield* publish(id, "kill", { signal: String(signal) }, sent);
  });

  const locateFreezer = Effect.fnUntraced(function* (operation: string, id: ContainerId) {
    const { container } = yield* find(operation, id);
    const { pid } = yield* requireLive(operation, id);
    const { linux } = yield* Records.spec.unpack(operation, container.spec);
    return yield* Freezer.locate(operation, { id, pid, cgroup: linux.cgroupsPath });
  });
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
    const task = yield* tasks.find(operation, id);
    if (!isPaused(task)) return yield* Effect.flatMap(locateFreezer(operation, id), thaw);
    const ask = aboutContainer(operation, id);
    yield* connection.call(Api.Tasks.Resume, { container_id: id }, ask);
  });

  const pauseContainer: EngineShape["pauseContainer"] = Effect.fn("Engine.pauseContainer")(
    function* (id) {
      const operation = "pause container";
      yield* find(operation, id);
      const task = yield* requireLive(operation, id);
      if (!isPaused(task)) return yield* Effect.flatMap(locateFreezer(operation, id), freeze);
      const detail = `Container ${id} is already paused.`;
      return yield* EngineConflict.make({ operation, detail });
    },
  );

  const unpauseContainer: EngineShape["unpauseContainer"] = Effect.fn("Engine.unpauseContainer")(
    function* (id) {
      const operation = "unpause container";
      yield* find(operation, id);
      const task = yield* requireLive(operation, id);
      if (isPaused(task)) return yield* resume(operation, id);
      return yield* EngineConflict.make({ operation, detail: `Container ${id} is not paused.` });
    },
  );

  const stopContainer: EngineShape["stopContainer"] = Effect.fn("Engine.stopContainer")(function* (
    id,
    { timeoutSeconds = STOP_TIMEOUT_SECONDS } = {},
  ) {
    const operation = "stop container";
    const found = yield* find(operation, id);
    yield* letRestart(operation, found, false);
    const process = yield* taskOf(operation, id);
    if (!isLive(process)) return;
    const signal = yield* Signals.parse(operation, found.created.stopSignal);
    const sent = yield* Clock.currentTimeNanos;
    yield* Effect.catchTags(tasks.signal(operation, id, signal), {
      EngineNotFound: () => Effect.void,
    });
    yield* publish(id, "kill", { signal: String(signal) }, sent);
    if (isPaused(process)) yield* resume(operation, id);
    yield* Effect.timeoutOrElse(Effect.asVoid(tasks.exit(operation, id)), {
      duration: Duration.seconds(timeoutSeconds),
      orElse: () =>
        Effect.andThen(
          publish(id, "kill", { signal: String(Signals.SIGKILL) }),
          tasks.kill(operation, id),
        ),
    });
    yield* disconnectEnded(operation, id);
    yield* publish(id, "stop");
  });

  const removeContainer: EngineShape["removeContainer"] = Effect.fn("Engine.removeContainer")(
    function* (id, { force = false } = {}) {
      const operation = "remove container";
      const remove = Effect.gen(function* () {
        const found = yield* find(operation, id);
        const { projectId, views } = found.created;
        const live = yield* runs(operation, id);
        if (live && !force) {
          const detail = `Container ${id} is running. Stop it first.`;
          return yield* EngineConflict.make({ operation, detail });
        }
        yield* letRestart(operation, found, false);
        if (live) yield* tasks.kill(operation, id);
        yield* probes.forget(id);
        yield* tasks.remove(operation, id);
        yield* networks.disconnect(operation, id);
        yield* consoles.remove(id);
        yield* snapshots.remove(operation, id, projectId);
        yield* Effect.forEach(views, (key) => snapshots.removeView(operation, key), inOrder);
        yield* Effect.mapError(logTargets.remove(id), failedAs(operation));
        yield* logs.remove(id);
        yield* etc.remove(id);
        yield* connection.call(Api.Containers.Delete, { id }, aboutContainer(operation, id));
        masks.delete(id);
      });
      yield* changing.withKey(id, remove);
    },
  );

  const updateContainer: EngineShape["updateContainer"] = Effect.fn("Engine.updateContainer")(
    function* (id, limits) {
      const operation = "update container";
      const ask = aboutContainer(operation, id);
      const update = Effect.gen(function* () {
        const { container } = yield* find(operation, id);
        const oci = yield* Records.spec.unpack(operation, container.spec);
        const wanted = OciSpec.resourcesOf(Policy.limitsOf(limits));
        if (yield* runs(operation, id)) {
          const resources = yield* Records.packResources(operation, wanted);
          yield* connection.call(Api.Tasks.Update, { container_id: id, resources }, ask);
        }
        const { linux } = oci;
        const spec = yield* Records.packSpec(operation, {
          ...oci,
          linux: { ...linux, resources: { ...linux.resources, ...wanted } },
        });
        const request = { container: { id, spec }, update_mask: { paths: ["spec"] } };
        yield* connection.call(Api.Containers.Update, request, ask);
      });
      yield* changing.withKey(id, update);
    },
  );

  const waitContainer: EngineShape["waitContainer"] = Effect.fn("Engine.waitContainer")(
    function* (id) {
      const operation = "wait container";
      yield* find(operation, id);
      if (!(yield* runs(operation, id))) {
        const { state } = yield* inspectContainer(id);
        return { exitCode: state.exitCode };
      }
      const exitCode = yield* tasks.exit(operation, id);
      yield* disconnectEnded(operation, id);
      return { exitCode };
    },
  );

  const stats: EngineShape["stats"] = Effect.fn("Engine.stats")(function* (id) {
    const operation = "stats";
    yield* find(operation, id);
    const target = { cgroupPath: Cgroups.containerPath(id), veth: Names.vethOf(installation, id) };
    const { cpu, memory, pids, traffic } = yield* Effect.catchTags(metrics.read(target), {
      CgroupNotFound: () =>
        EngineConflict.make({ operation, detail: `Container ${id} is not running.` }),
    });
    return {
      networks: { rxBytes: traffic?.rxBytes ?? 0, txBytes: traffic?.txBytes ?? 0 },
      cpuUsageNanos: (cpu?.usageUsec ?? 0) * 1000,
      memoryBytes: memory.workingSet ?? memory.current ?? 0,
      pids: pids.current ?? 0,
    };
  });

  const attach: EngineShape["attach"] = Effect.fn("Engine.attach")(function* (id) {
    const operation = "attach";
    const open = Effect.gen(function* () {
      const { created } = yield* find(operation, id);
      const settings = settingsOf(created);
      if (settings === null) {
        const detail = `Container ${id} writes to a file. Read its logs instead.`;
        return yield* EngineConflict.make({ operation, detail });
      }
      const live = yield* runs(operation, id);
      return yield* consoles.attach(id, { ...settings, isLive: live });
    });
    return yield* changing.withKey(id, open);
  });

  /** Watches a live container, keeps it running and reads its output, as whoever started it did. */
  const adopt = Effect.fnUntraced(function* (operation: string, id: string) {
    const { found, process } = yield* lookLocked(operation, id);
    if (!isLive(process)) return;
    if (!Restarts.isWatched(found.container.labels)) yield* letRestart(operation, found, true);
    const settings = settingsOf(found.created);
    if (settings !== null) yield* consoles.adopt(id, settings);
  });

  const fileLines = (id: string, tail: number | undefined) =>
    fs.readFileString(logPathOf(id)).pipe(
      JsonFile.orWhenMissing(""),
      Effect.mapBoth({
        onFailure: failedAs("logs"),
        onSuccess: (text) =>
          Arr.map(Logs.linesOf(text, tail), (line): RawChunk => ({
            stream: "stdout",
            chunk: new TextEncoder().encode(line),
          })),
      }),
    );

  const readLogs: EngineShape["logs"] = (id, given = {}) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const operation = "logs";
        const { created } = yield* find(operation, id);
        if (created.output === "streamed") return Stream.empty;
        // Covers what was written before a value was a secret.
        const mask = yield* maskOf(operation, id);
        if (created.output === "file") {
          return Masking.masked(mask, Stream.fromIterableEffect(fileLines(id, given.tail))).output;
        }
        if (!(yield* runs(operation, id))) yield* consoles.settled(id);
        // After a restart, a follower can come before the output is read again.
        else if (given.follow === true) yield* changing.withKey(id, adopt(operation, id));
        return Masking.masked(mask, logs.read(id, given)).output;
      }),
    );

  const exec: EngineShape["exec"] = Effect.fn("Engine.exec")(function* (id, command) {
    const operation = "exec";
    const found = yield* find(operation, id);
    const task = yield* requireLive(operation, id);
    if (isPaused(task)) {
      return yield* EngineConflict.make({ operation, detail: `Container ${id} is paused.` });
    }
    const process = yield* commandOf(operation, found, command);
    const { pid, output, exited } = yield* execs.run(operation, id, process).pipe(
      Effect.catchTags({
        EngineError: (error) =>
          UNRUNNABLE.test(error.detail)
            ? EngineBadRequest.make({ operation, detail: error.detail })
            : Effect.fail(error),
      }),
    );
    return {
      output,
      inspect: Effect.map(exited, (exitCode) => ({ running: exitCode === null, pid, exitCode })),
    };
  });

  const inBackground = (what: string, pass: Effect.Effect<void, { readonly _tag: string }>) =>
    pass.pipe(
      Loops.retry(whileOffline),
      Effect.catch((error) => Effect.logWarning(what, { error })),
      Background.forkScoped,
    );

  yield* inBackground(
    "log shippers may miss some logs",
    creating.use(
      Effect.flatMap(owned("log targets"), (all) =>
        logTargets.repair(
          Arr.map(all, ({ id, container: { labels }, created: { output } }) => ({
            id,
            labels,
            output,
          })),
        ),
      ),
    ),
  );

  yield* inBackground(
    "the containers that an earlier alloco left running were not adopted",
    Effect.gen(function* () {
      const operation = "adopt containers";
      const all = yield* owned(operation);
      for (const { container: id } of yield* networks.endpoints) {
        yield* recoverInBackground(id, disconnectEnded(operation, id));
      }
      for (const { id } of all) {
        yield* recoverInBackground(id, changing.withKey(id, adopt(operation, id)));
      }
    }),
  );

  // containerd only ever appends to the logs it writes itself.
  yield* Effect.gen(function* () {
    const all = yield* owned("logs");
    const files = Arr.filter(all, ({ created }) => created.output === "file");
    yield* Effect.forEach(files, ({ id }) => Logs.bound(fs, logPathOf(id)), inOrder);
  }).pipe(
    Effect.catch((error) => Effect.logWarning("a container's log was not shortened", error)),
    Effect.delay("1 minute"),
    Loops.forever,
    Background.forkScoped,
  );

  return {
    installation,
    ping: onlyOffline(Effect.asVoid(HostFacts.version(connection))),
    info,
    events: Events.make({
      connection,
      installation,
      local,
      describe: (id) => Effect.map(find("events", id), attributesOf),
      describeAll: Effect.map(
        owned("events"),
        (all) => new Map(Arr.map(all, (each) => [each.id, attributesOf(each)] as const)),
      ),
    }),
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
    createContainer: fenced(
      "Engine.createContainer",
      Create.make({
        node: { installation, lsm },
        architecture,
        initPath,
        connection,
        host,
        creating,
        everyContainer: everyContainer("create container"),
        images,
        snapshots,
        volumes,
        etc,
        logPathOf,
        logTargets,
      }),
    ),
    inspectContainer,
    listContainers,
    listLiveMounters,
    startContainer: fenced("Engine.startContainer", startContainer),
    stopContainer: fenced("Engine.stopContainer", stopContainer),
    killContainer,
    freezerOf: Effect.fn("Engine.freezerOf")((id) => locateFreezer("pause container", id)),
    freeze,
    thaw,
    pauseContainer,
    unpauseContainer,
    removeContainer: fenced("Engine.removeContainer", removeContainer),
    updateContainer,
    waitContainer,
    stats,
    traffic: (id) => metrics.traffic(Names.vethOf(installation, id)),
    logs: readLogs,
    attach,
    maskText: (id) => Effect.map(maskOf("mask text", id), (mask) => mask.text),
    exec,
  } satisfies EngineShape;
});
