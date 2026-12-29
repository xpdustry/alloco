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
import { EngineConflict, EngineError, EngineNotFound, failedAs } from "../EngineErrors.ts";
import { ContainerId } from "../EngineTypes.ts";
import { Label } from "../Labels.ts";
import {
  ImageId,
  REPLACES_LABEL,
  type SelfContainer,
  type SelfContainersShape,
} from "../SelfObjects.ts";
import { RUNTIME } from "./ContainerdCreate.ts";
import * as Api from "./ContainerdMessages.ts";
import * as Restarts from "./ContainerdRestarts.ts";
import * as Records from "./ContainerExtensionCodecs.ts";
import { aboutContainer, connect } from "./Grpc.ts";
import * as HostFacts from "./HostFacts.ts";
import * as Images from "./Images.ts";
import { withLease } from "./Leases.ts";
import * as Logs from "./Logs.ts";
import * as OciSpec from "./OciSpec.ts";
import * as Registry from "./Registry.ts";
import * as Signals from "./Signals.ts";
import * as Snapshots from "./Snapshots.ts";
import * as Tasks from "./Tasks.ts";

/** Has the container's name, so that `ctr containers ls 'labels."alloco.self"==alloco'` finds it. */
const NAME_LABEL = "alloco.self";
const PREFIX = "alloco-";
const RESTART_MONITOR = "io.containerd.monitor.container.v1";

const isImageId = Schema.is(ImageId);

export const make = Effect.fn("SelfContainers.make")(function* (socketPath: string) {
  const connection = yield* connect(socketPath);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const architecture = yield* NodeArchitecture;
  const { resolveImage } = yield* Registry.make;
  const images = Images.make({ connection, architecture, resolveImage });
  const snapshots = Snapshots.make(connection);
  const tasks = Tasks.make(connection);

  const having = (operation: string, filter: string) =>
    connection.stream(Api.Containers.ListStream, { filters: [filter] }, { operation }).pipe(
      Stream.runCollect,
      Effect.map((answers) => answers.flatMap(({ container }) => container ?? [])),
    );
  const all = (operation: string) => having(operation, `labels."${NAME_LABEL}"`);

  const lookup = (operation: string, ref: string) =>
    Effect.map(all(operation), (found) =>
      Arr.findFirst(found, ({ id, labels }) => id === ref || labels[NAME_LABEL] === ref),
    );

  const describe = (operation: string, container: Api.Container) =>
    Effect.map(Records.self.unpack(operation, container.extensions[Records.SELF]), (created) => ({
      ...created,
      labels: container.labels,
    }));

  const find = Effect.fnUntraced(function* (operation: string, id: string) {
    const found = yield* lookup(operation, id);
    if (Option.isSome(found)) return yield* describe(operation, found.value);
    return yield* EngineNotFound.make({ operation, kind: "container", id });
  });

  const requireFree = Effect.fnUntraced(function* (operation: string, name: string, id?: string) {
    const taken = yield* lookup(operation, name);
    if (Option.isNone(taken) || taken.value.id === id) return;
    const detail = `The name ${name} is in use by another container.`;
    return yield* EngineConflict.make({ operation, detail });
  });

  const isLive = (operation: string, id: string) =>
    Effect.map(tasks.find(operation, id), (task) => task?.status === Api.TaskStatus.running);

  const viewOf = Effect.fnUntraced(function* (operation: string, container: Api.Container) {
    const { id, image, labels } = container;
    const live = yield* isLive(operation, id);
    const watched = Restarts.isWatched(labels);
    return {
      ...(yield* describe(operation, container)),
      id: ContainerId.make(id),
      name: labels[NAME_LABEL] ?? id,
      image,
      running: live || watched,
      restarting: !live && watched,
      restartCount: Restarts.countOf(labels),
      restartPolicy: Restarts.policyOf(labels),
      watched,
    } satisfies SelfContainer;
  });

  /** The plugin of containerd that runs, if it does. */
  const plugin = Effect.fnUntraced(function* (operation: string, type: string, id: string) {
    const filters = [`type==${type},id==${id}`];
    const { plugins } = yield* connection.call(Api.Plugins, { filters }, { operation });
    return plugins.find(({ init_err: failure }) => failure === undefined);
  });

  const end = Effect.fnUntraced(function* (operation: string, id: string, within: Duration.Input) {
    yield* Restarts.relabel(connection, operation, id, Restarts.UNWATCHED);
    if (!(yield* isLive(operation, id))) return;
    yield* Effect.catchTags(tasks.signal(operation, id, Signals.SIGTERM), {
      EngineNotFound: () => Effect.void,
    });
    yield* Effect.timeoutOrElse(Effect.asVoid(tasks.exit(operation, id)), {
      duration: within,
      orElse: () => tasks.kill(operation, id),
    });
  });

  return {
    version: HostFacts.version(connection),
    storageDir: Effect.gen(function* () {
      const operation = "find containerd's storage";
      const found = yield* plugin(operation, "io.containerd.snapshotter.v1", Snapshots.SNAPSHOTTER);
      const root = found?.exports["root"];
      if (root !== undefined) return path.dirname(root);
      const detail = `containerd has no ${Snapshots.SNAPSHOTTER} snapshotter. Enable it in containerd's config.`;
      return yield* EngineError.make({ operation, detail });
    }),
    restartMonitor: Effect.gen(function* () {
      const operation = "find containerd's restart monitor";
      if ((yield* plugin(operation, RESTART_MONITOR, "restart")) !== undefined) return;
      const detail = `containerd does not run its restart monitor. Remove ${RESTART_MONITOR}.restart from disabled_plugins in containerd's config.`;
      return yield* EngineError.make({ operation, detail });
    }),
    gatewayLogs: (engineDir) =>
      Effect.map(
        having("list gateways", `labels."${Label.kind}"==gateway`),
        Arr.map(({ id }) => Logs.outputOf(engineDir, id)),
      ),
    pullImage: (ref) => Effect.asVoid(images.pullImage(ref)),
    list: Effect.flatMap(all("list alloco's containers"), (found) =>
      Effect.forEach(found, (container) => viewOf("list alloco's containers", container), {
        concurrency: 8,
      }),
    ),
    inspect: Effect.fn("SelfContainers.inspect")(function* (ref) {
      const operation = "inspect alloco's container";
      const found = yield* lookup(operation, ref);
      if (Option.isNone(found)) return Option.none<SelfContainer>();
      return yield* Effect.asSome(viewOf(operation, found.value));
    }),
    inspectImage: Effect.fn("SelfContainers.inspectImage")(
      function* (ref) {
        const { id, repoDigests } = yield* images.inspectImage(ref);
        const { config } = yield* images.resolve("inspect image", ref);
        if (isImageId(id)) return { id, repoDigests, labels: config.Labels ?? {} };
        const detail = `${ref} has no SHA-256 digest.`;
        return yield* EngineError.make({ operation: "inspect image", detail });
      },
      Effect.asSome,
      Effect.catchTags({ EngineNotFound: () => Effect.succeedNone }),
    ),

    withImageFile: Effect.fn("SelfContainers.withImageFile")(function* (image, file, use) {
      const operation = `read ${file} from an image`;
      const { chainId } = yield* images.resolve(operation, image);
      const key = `${PREFIX}view-${Crypto.randomHex(16)}`;
      const read = Effect.fnUntraced(function* (view: ReadonlyArray<Api.Mount>) {
        const paths = Arr.map(Snapshots.layersOf(view), (layer) => path.join(layer, file));
        const found = yield* Effect.findFirst(paths, (each) =>
          Effect.orElseSucceed(fs.exists(each), () => false),
        );
        if (Option.isSome(found)) return yield* use(found.value);
        return yield* EngineError.make({ operation, detail: `${image} does not have it.` });
      });
      return yield* withLease(connection, operation, (lease) =>
        Effect.acquireUseRelease(snapshots.view(operation, lease, { key, chainId }), read, () =>
          Effect.ignore(snapshots.remove(operation, key)),
        ),
      );
    }),

    create: Effect.fn("SelfContainers.create")(function* (spec) {
      const operation = "create alloco's container";
      yield* requireFree(operation, spec.name);
      const id = ContainerId.make(`${PREFIX}${Crypto.randomHex(16)}`);
      const { name, config, chainId } = yield* images.resolve(operation, spec.image);
      const logPath = path.join(spec.logDir, `${id}.log`);
      const { env, mounts, image: imageId } = spec;
      const created = yield* Records.self.pack(operation, { imageId, env, mounts, logPath });
      const container = {
        id,
        labels: {
          ...config.Labels,
          ...spec.labels,
          [NAME_LABEL]: spec.name,
          ...Restarts.labelsFor(logPath, spec.restartPolicy),
        },
        image: name,
        runtime: { name: RUNTIME },
        spec: yield* Records.packSpec(operation, OciSpec.makeSelf(id, spec, config)),
        snapshotter: Snapshots.SNAPSHOTTER,
        snapshot_key: id,
        extensions: { [Records.SELF]: created },
      };
      yield* withLease(connection, operation, (lease) =>
        Effect.andThen(
          snapshots.prepare(operation, lease, { key: id, chainId }),
          connection.call(Api.Containers.Create, { container }, { operation, lease }),
        ),
      );
      return id;
    }),

    start: Effect.fn("SelfContainers.start")(function* (id) {
      const operation = "start alloco's container";
      const { logPath, labels } = yield* find(operation, id);
      const start = Effect.gen(function* () {
        const task = yield* tasks.find(operation, id);
        if (task?.status === Api.TaskStatus.running) return;
        // Something else may have created it and not started it.
        if (task?.status === Api.TaskStatus.created) {
          return yield* tasks.start(operation, id, task.pid);
        }
        yield* tasks.replace(operation, id, task);
        const rootfs = yield* snapshots.mounts(operation, id);
        const uri = `file://${logPath}`;
        const { pid } = yield* connection.call(
          Api.Tasks.Create,
          { container_id: id, rootfs, stdout: uri, stderr: uri },
          aboutContainer(operation, id),
        );
        yield* tasks.start(operation, id, pid);
      });
      yield* Tasks.retryingRaces(start);
      if (Restarts.policyOf(labels) !== "always") return;
      yield* Restarts.relabel(connection, operation, id, Restarts.WATCHED);
    }),

    stop: Effect.fn("SelfContainers.stop")(function* (id, { timeoutSeconds }) {
      const operation = "stop alloco's container";
      yield* find(operation, id);
      yield* end(operation, id, Duration.seconds(timeoutSeconds));
    }),

    remove: Effect.fn("SelfContainers.remove")(function* (id, { keepLog = false } = {}) {
      const operation = "remove alloco's container";
      const { logPath } = yield* find(operation, id);
      yield* end(operation, id, 0);
      yield* tasks.remove(operation, id);
      yield* snapshots.remove(operation, id);
      yield* connection.call(Api.Containers.Delete, { id }, aboutContainer(operation, id));
      if (keepLog) return;
      yield* Effect.ignore(fs.remove(logPath, { force: true }));
      yield* Effect.ignore(fs.remove(Logs.olderOf(logPath), { force: true }));
    }),

    rename: Effect.fn("SelfContainers.rename")(function* (id, name) {
      const operation = "rename alloco's container";
      yield* requireFree(operation, name, id);
      const labels = { [NAME_LABEL]: name, [REPLACES_LABEL]: Restarts.DROPPED };
      yield* Restarts.relabel(connection, operation, id, labels);
    }),

    setRestartPolicy: Effect.fn("SelfContainers.setRestartPolicy")(function* (id, policy) {
      const operation = "set the restart policy";
      const { logPath } = yield* find(operation, id);
      const live = yield* isLive(operation, id);
      yield* Restarts.relabel(connection, operation, id, {
        ...Restarts.labelsFor(logPath, policy),
        ...(policy === "always" && live ? Restarts.WATCHED : {}),
        ...(policy === "no" ? Restarts.UNWATCHED : {}),
      });
    }),

    boundLogs: Effect.gen(function* () {
      const operation = "shorten alloco's logs";
      const containers = yield* all(operation);
      yield* Effect.forEach(
        containers,
        (container) =>
          Effect.flatMap(describe(operation, container), ({ logPath }) =>
            Effect.mapError(Logs.bound(fs, logPath), failedAs(operation)),
          ),
        { concurrency: 1, discard: true },
      );
    }),
  } satisfies SelfContainersShape;
});
