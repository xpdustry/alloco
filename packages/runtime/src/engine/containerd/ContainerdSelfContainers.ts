import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { NodeArchitecture } from "../../host/Architecture.ts";
import { EngineConflict, EngineError, EngineNotFound } from "../EngineErrors.ts";
import { ContainerId } from "../EngineTypes.ts";
import { Label } from "../Labels.ts";
import {
  REPLACES_LABEL,
  ImageId,
  type SelfContainer,
  type SelfContainersShape,
  type SelfSpec,
} from "../SelfObjects.ts";
import {
  type Container,
  Containers,
  Introspection,
  Tasks,
  TaskStatus,
} from "./ContainerdMessages.ts";
import * as Restarts from "./ContainerdRestarts.ts";
import { abandoning, discard, exitOf, untilTaskIsFree } from "./ContainerdWaits.ts";
import * as Records from "./ContainerExtensionCodecs.ts";
import * as Grpc from "./Grpc.ts";
import * as Images from "./Images.ts";
import { withLease } from "./Leases.ts";
import * as LogFiles from "./LogFiles.ts";
import * as Registry from "./Registry.ts";
import * as Spec from "./SelfSpec.ts";
import * as Signals from "./Signals.ts";
import * as Snapshots from "./Snapshots.ts";
import * as Versions from "./Versions.ts";

/** Has the container's name, so that `ctr containers ls 'labels."alloco.self"==alloco'` finds it. */
const NAME_LABEL = "alloco.self";
const PREFIX = "alloco-";
const RESTART_MONITOR = "io.containerd.monitor.container.v1";
const KILL_TIMEOUT = "30 seconds";
const LOG_LIMIT_BYTES = 10 * 1024 * 1024;

const isImageId = Schema.is(ImageId);

const missing = (operation: string, id: string) =>
  EngineNotFound.make({ operation, kind: "container", id });

export const make = Effect.fn("SelfContainers.make")(function* (socketPath: string) {
  const connection = yield* Grpc.connect(socketPath);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const architecture = yield* NodeArchitecture;
  const { resolveImage } = yield* Registry.make;
  const images = Images.make({ connection, architecture, resolveImage });
  const snapshots = Snapshots.unlimited(connection);

  const askOf = (operation: string, id: string): Grpc.Ask => ({
    operation,
    target: { kind: "container", id },
  });

  const having = (operation: string, filter: string) =>
    connection.stream(Containers.ListStream, { filters: [filter] }, { operation }).pipe(
      Stream.runCollect,
      Effect.map((answers) =>
        Arr.flatMap(answers, ({ container }) => (container === undefined ? [] : [container])),
      ),
    );

  const all = (operation: string) => having(operation, `labels."${NAME_LABEL}"`);

  const plugin = Effect.fnUntraced(function* (operation: string, type: string, id: string) {
    const { plugins } = yield* connection.call(
      Introspection.Plugins,
      { filters: [`type==${type},id==${id}`] },
      { operation },
    );
    return plugins.find(({ init_err: failure }) => failure === undefined);
  });

  const lookup = (operation: string, ref: string) =>
    Effect.map(all(operation), (found) =>
      Arr.findFirst(found, ({ id, labels }) => id === ref || labels[NAME_LABEL] === ref),
    );

  const find = (operation: string, id: string) =>
    Effect.flatMap(
      lookup(operation, id),
      Option.match({ onNone: () => missing(operation, id), onSome: Effect.succeed }),
    );

  const createdOf = (operation: string, { extensions }: Container) =>
    Records.self.unpack(operation, extensions[Records.SELF]);

  const taskOf = (operation: string, id: string) =>
    connection.call(Tasks.Get, { container_id: id }, askOf(operation, id)).pipe(
      Effect.map(({ process }) => process ?? null),
      Effect.catchTags({ EngineNotFound: () => Effect.succeed(null) }),
    );

  const isLive = (operation: string, id: string) =>
    Effect.map(
      taskOf(operation, id),
      (process) => process !== null && process.status === TaskStatus.running,
    );

  const relabel = (operation: string, id: string, labels: Readonly<Record<string, string>>) =>
    Effect.asVoid(
      connection.call(Containers.Update, Restarts.relabelled(id, labels), askOf(operation, id)),
    );

  const viewOf = Effect.fnUntraced(function* (operation: string, container: Container) {
    const { id, image, labels } = container;
    const { imageId, env, mounts, logPath } = yield* createdOf(operation, container);
    const live = yield* isLive(operation, id);
    const restarting = !live && Restarts.isWatched(labels);
    const view: SelfContainer = {
      id: ContainerId.make(id),
      name: labels[NAME_LABEL] ?? id,
      image,
      imageId,
      env,
      running: live || restarting,
      restarting,
      restartCount: Restarts.countOf(labels),
      restartPolicy: Restarts.policyOf(labels),
      watched: Restarts.isWatched(labels),
      labels,
      mounts,
      logPath,
    };
    return view;
  });

  const inspect: SelfContainersShape["inspect"] = Effect.fn("SelfContainers.inspect")(
    function* (ref) {
      const operation = "inspect alloco's container";
      const found = yield* lookup(operation, ref);
      return yield* Option.match(found, {
        onNone: () => Effect.succeedNone,
        onSome: (container) => Effect.asSome(viewOf(operation, container)),
      });
    },
  );

  const imageOf = Effect.fnUntraced(function* (operation: string, ref: string) {
    const [{ config }, { id, repoDigests }] = yield* Effect.all(
      [images.resolve(operation, ref), images.inspectImage(ref)],
      { concurrency: "unbounded" },
    );
    if (!isImageId(id)) {
      return yield* EngineError.make({ operation, detail: `${ref} has no SHA-256 digest.` });
    }
    return { id, repoDigests, labels: config.Labels ?? {} };
  });

  const inspectImage: SelfContainersShape["inspectImage"] = (ref) =>
    imageOf("inspect image", ref).pipe(
      Effect.asSome,
      Effect.catchTags({ EngineNotFound: () => Effect.succeedNone }),
    );

  const withImageFile: SelfContainersShape["withImageFile"] = Effect.fn(
    "SelfContainers.withImageFile",
  )(function* (image, file, use) {
    const operation = `read ${file} from an image`;
    const { chainId } = yield* images.resolve(operation, image);
    const key = `${PREFIX}view-${Crypto.randomHex(16)}`;
    return yield* withLease(connection, operation, (lease) =>
      Effect.acquireUseRelease(
        snapshots.layers(operation, lease, { key, chainId }),
        Effect.fnUntraced(function* (layers) {
          const paths = Arr.map(layers, (layer) => path.join(layer, file));
          const found = yield* Effect.findFirst(paths, (each) =>
            Effect.orElseSucceed(fs.exists(each), () => false),
          );
          if (Option.isNone(found)) {
            return yield* EngineError.make({ operation, detail: `${image} does not have it.` });
          }
          return yield* use(found.value);
        }),
        () => Effect.ignore(snapshots.remove(operation, key)),
      ),
    );
  });

  const create: SelfContainersShape["create"] = Effect.fn("SelfContainers.create")(function* (
    spec: SelfSpec,
  ) {
    const operation = "create alloco's container";
    const taken = yield* lookup(operation, spec.name);
    if (Option.isSome(taken)) {
      return yield* EngineConflict.make({
        operation,
        detail: `The name ${spec.name} is in use by another container.`,
      });
    }
    const id = ContainerId.make(`${PREFIX}${Crypto.randomHex(16)}`);
    const { name, config, chainId } = yield* images.resolve(operation, spec.image);
    const logPath = path.join(spec.logDir, `${id}.log`);
    const created = yield* Records.self.pack(operation, {
      imageId: spec.image,
      env: spec.env,
      mounts: spec.mounts,
      logPath,
    });
    const container = {
      id,
      labels: {
        ...config.Labels,
        ...spec.labels,
        [NAME_LABEL]: spec.name,
        ...Restarts.labelsFor(logPath, spec.restartPolicy),
      },
      image: name,
      runtime: { name: "io.containerd.runc.v2" },
      spec: yield* Records.selfSpec.pack(operation, Spec.make(id, spec, config)),
      snapshotter: Snapshots.SNAPSHOTTER,
      snapshot_key: id,
      extensions: { [Records.SELF]: created },
    };
    yield* withLease(connection, operation, (lease) =>
      Effect.andThen(
        snapshots.prepare(operation, lease, { id, chainId }),
        connection.call(Containers.Create, { container }, { operation, lease }),
      ),
    );
    return id;
  });

  const deleteTask = (operation: string, id: string) =>
    connection
      .call(Tasks.Delete, { container_id: id }, askOf(operation, id))
      .pipe(Effect.asVoid, Effect.catchTags({ EngineNotFound: () => Effect.void }));

  const start: SelfContainersShape["start"] = Effect.fn("SelfContainers.start")(function* (id) {
    const operation = "start alloco's container";
    const ask = askOf(operation, id);
    const found = yield* find(operation, id);
    const { logPath } = yield* createdOf(operation, found);
    const abandon = discard(connection, { container_id: id }, ask);
    yield* untilTaskIsFree(
      Effect.fnUntraced(function* (free) {
        const task = yield* taskOf(operation, id);
        if (task?.status === TaskStatus.running) return;
        yield* free(operation, id, task, deleteTask(operation, id));
        const rootfs = yield* snapshots.mounts(operation, id);
        const uri = `file://${logPath}`;
        yield* abandoning(
          connection.call(
            Tasks.Create,
            { container_id: id, rootfs, stdout: uri, stderr: uri },
            ask,
          ),
          abandon,
        );
        yield* Effect.onError(
          connection.call(Tasks.Start, { container_id: id }, ask),
          () => abandon,
        );
      }),
    );
    if (Restarts.policyOf(found.labels) === "always") {
      yield* relabel(operation, id, Restarts.WATCHED);
    }
  });

  const signal = (operation: string, id: string, number: number) =>
    connection
      .call(Tasks.Kill, { container_id: id, signal: number }, askOf(operation, id))
      .pipe(Effect.asVoid, Effect.catchTags({ EngineNotFound: () => Effect.void }));

  const end = Effect.fnUntraced(function* (operation: string, id: string, within: Duration.Input) {
    const ended = exitOf(connection, { container_id: id }, askOf(operation, id));
    const killed = signal(operation, id, Signals.SIGKILL).pipe(
      Effect.andThen(ended),
      Effect.timeoutOrElse({
        duration: KILL_TIMEOUT,
        orElse: () =>
          EngineError.make({ operation, detail: `Container ${id} did not end after SIGKILL.` }),
      }),
    );
    yield* relabel(operation, id, Restarts.UNWATCHED);
    if (!(yield* isLive(operation, id))) return;
    yield* signal(operation, id, Signals.SIGTERM);
    yield* Effect.timeoutOrElse(ended, { duration: within, orElse: () => killed });
  });

  const stop: SelfContainersShape["stop"] = Effect.fn("SelfContainers.stop")(function* (
    id,
    { timeoutSeconds },
  ) {
    const operation = "stop alloco's container";
    yield* find(operation, id);
    yield* end(operation, id, Duration.seconds(timeoutSeconds));
  });

  const remove: SelfContainersShape["remove"] = Effect.fn("SelfContainers.remove")(function* (
    id,
    { keepLog = false } = {},
  ) {
    const operation = "remove alloco's container";
    const container = yield* find(operation, id);
    const { logPath } = yield* createdOf(operation, container);
    yield* end(operation, id, 0);
    yield* deleteTask(operation, id);
    yield* snapshots.remove(operation, id);
    yield* connection.call(Containers.Delete, { id }, askOf(operation, id));
    if (keepLog) return;
    yield* Effect.forEach(
      [logPath, LogFiles.olderOf(logPath)],
      (file) => Effect.ignore(fs.remove(file, { force: true })),
      { concurrency: 1, discard: true },
    );
  });

  const rename: SelfContainersShape["rename"] = Effect.fn("SelfContainers.rename")(
    function* (id, name) {
      const operation = "rename alloco's container";
      const taken = yield* lookup(operation, name);
      if (Option.exists(taken, (other) => other.id !== id)) {
        return yield* EngineConflict.make({
          operation,
          detail: `The name ${name} is in use by another container.`,
        });
      }
      yield* relabel(operation, id, { [NAME_LABEL]: name, [REPLACES_LABEL]: Restarts.DROPPED });
    },
  );

  const setRestartPolicy: SelfContainersShape["setRestartPolicy"] = Effect.fn(
    "SelfContainers.setRestartPolicy",
  )(function* (id, policy) {
    const operation = "set the restart policy";
    const found = yield* find(operation, id);
    const { logPath } = yield* createdOf(operation, found);
    const live = yield* isLive(operation, id);
    yield* relabel(operation, id, {
      ...Restarts.labelsFor(logPath, policy),
      ...(policy === "always" && live ? Restarts.WATCHED : {}),
      ...(policy === "no" ? Restarts.UNWATCHED : {}),
    });
  });

  return {
    version: Effect.tap(Versions.read(connection), Versions.requireSupported),
    storageDir: Effect.gen(function* () {
      const operation = "find containerd's storage";
      const found = yield* plugin(operation, "io.containerd.snapshotter.v1", Snapshots.SNAPSHOTTER);
      const root = found?.exports["root"];
      return root === undefined
        ? yield* EngineError.make({
            operation,
            detail: `containerd has no ${Snapshots.SNAPSHOTTER} snapshotter. Enable it in containerd's config.`,
          })
        : path.dirname(root);
    }),
    restartMonitor: Effect.gen(function* () {
      const operation = "find containerd's restart monitor";
      const found = yield* plugin(operation, RESTART_MONITOR, "restart");
      if (found !== undefined) return;
      return yield* EngineError.make({
        operation,
        detail: `containerd does not run its restart monitor. Remove ${RESTART_MONITOR}.restart from disabled_plugins in containerd's config.`,
      });
    }),
    gatewayLogs: (engineDir) =>
      Effect.map(
        having("list gateways", `labels."${Label.kind}"==gateway`),
        Arr.map(({ id }) => LogFiles.outputOf(engineDir, id)),
      ),
    pullImage: (ref) => Effect.asVoid(images.pullImage(ref)),
    list: Effect.flatMap(all("list alloco's containers"), (found) =>
      Effect.forEach(found, (container) => viewOf("list alloco's containers", container), {
        concurrency: 8,
      }),
    ),
    inspect,
    inspectImage,
    withImageFile,
    create,
    start,
    stop,
    remove,
    rename,
    setRestartPolicy,
    boundLogs: Effect.gen(function* () {
      const operation = "shorten alloco's logs";
      const containers = yield* all(operation);
      yield* Effect.forEach(
        containers,
        (container) =>
          createdOf(operation, container).pipe(
            Effect.flatMap(({ logPath }) => LogFiles.bound(fs, logPath, LOG_LIMIT_BYTES)),
          ),
        { concurrency: 1, discard: true },
      );
    }).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          EngineError.make({ operation: "shorten alloco's logs", detail: error.message }),
      }),
    ),
  } satisfies SelfContainersShape;
});
