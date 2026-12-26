import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { EngineConflict, type EngineFailure, EngineNotFound } from "./EngineErrors.ts";
import { ContainerId } from "./EngineTypes.ts";
import { SelfContainers } from "./SelfContainerSpecs.ts";
import {
  type ImageFound,
  REPLACES_LABEL,
  type SelfContainer,
  type SelfContainersShape,
  type SelfSpec,
} from "./SelfObjects.ts";

interface FakeSelfContainer extends SelfContainer {
  readonly cmd?: ReadonlyArray<string> | undefined;
}

type Operation = Exclude<
  keyof SelfContainersShape,
  | "list"
  | "inspect"
  | "inspectImage"
  | "storageDir"
  | "version"
  | "restartMonitor"
  | "gatewayLogs"
  | "boundLogs"
  | "withImageFile"
>;

type FakeImage = Omit<ImageFound, "labels"> & { readonly labels?: ImageFound["labels"] };

interface Shape {
  readonly seed: (
    container: Omit<
      FakeSelfContainer,
      "id" | "imageId" | "restartCount" | "restarting" | "watched" | "mounts" | "logPath"
    > & {
      readonly id: string;
      readonly imageId?: string;
      readonly restartCount?: number;
      readonly restarting?: boolean;
      /** Defaults to what a start under its policy leaves. */
      readonly watched?: boolean;
      readonly mounts?: SelfContainer["mounts"];
      readonly logPath?: string;
    },
  ) => void;
  readonly addImage: (ref: string, image: FakeImage) => void;
  /** Gives an image a file, whose content is that of `source` on this host. */
  readonly addImageFile: (image: string, file: string, source: string) => void;
  readonly removeImage: (ref: string) => void;
  readonly addRemote: (ref: string, image: FakeImage) => void;
  readonly removeRemote: (ref: string) => void;
  /** Makes `version` answer, or refuse, what `version` says. */
  readonly setVersion: (version: Effect.Effect<string, EngineFailure>) => void;
  readonly setRestartMonitor: (monitor: Effect.Effect<void, EngineFailure>) => void;
  /** Adds a gateway whose log is `name` in its engine directory. */
  readonly addGateway: (name: string) => void;
  readonly all: () => ReadonlyArray<FakeSelfContainer>;
  readonly byName: (name: string) => FakeSelfContainer | undefined;
  readonly onStart: (
    hook: (container: FakeSelfContainer) => Effect.Effect<void, EngineFailure>,
  ) => void;
  readonly onCall: (
    hook: (operation: keyof SelfContainersShape) => Effect.Effect<void, EngineFailure>,
  ) => void;
  readonly calls: () => ReadonlyArray<string>;
}

export class FakeSelfContainersControl extends Context.Service<FakeSelfContainersControl, Shape>()(
  "alloco/engine/FakeSelfContainersControl",
) {}

const make = Effect.sync(() => {
  const containers = new Map<string, FakeSelfContainer>();
  const images = new Map<string, ImageFound>();
  const imageFiles = new Map<string, string>();
  const remote = new Map<string, ImageFound>();
  let engineVersion: Effect.Effect<string, EngineFailure> = Effect.succeed("2.4.4");
  let restartMonitor: Effect.Effect<void, EngineFailure> = Effect.void;
  const gateways: Array<string> = [];
  const imageOf = (image: FakeImage): ImageFound => ({ ...image, labels: image.labels ?? {} });
  const log: Array<string> = [];
  let startHook: (container: FakeSelfContainer) => Effect.Effect<void, EngineFailure> = () =>
    Effect.void;
  let callHook: (operation: keyof SelfContainersShape) => Effect.Effect<void, EngineFailure> = () =>
    Effect.void;
  const hooked = <A>(
    operation: keyof SelfContainersShape,
    effect: Effect.Effect<A, EngineFailure>,
  ) =>
    Effect.andThen(
      Effect.suspend(() => callHook(operation)),
      effect,
    );
  let created = 0;

  const find = (ref: string) =>
    containers.get(ref) ?? [...containers.values()].find((container) => container.name === ref);

  const existing = (operation: Operation, id: ContainerId) =>
    Effect.suspend(() => {
      const found = containers.get(id);
      return found === undefined
        ? Effect.fail(EngineNotFound.make({ operation, kind: "container", id }))
        : Effect.succeed(found);
    });

  const change = (
    operation: Operation,
    id: ContainerId,
    update: (container: FakeSelfContainer) => FakeSelfContainer,
    entry: (container: FakeSelfContainer) => string,
  ) =>
    Effect.map(existing(operation, id), (container) => {
      log.push(entry(container));
      containers.set(id, update(container));
    });

  const create = (spec: SelfSpec) =>
    Effect.suspend((): Effect.Effect<ContainerId, EngineFailure> => {
      if (find(spec.name) !== undefined) {
        return Effect.fail(EngineConflict.make({ operation: "create", detail: "name in use" }));
      }
      if (![...images.values()].some((image) => image.id === spec.image)) {
        return Effect.fail(
          EngineNotFound.make({ operation: "create", kind: "image", id: spec.image }),
        );
      }
      created += 1;
      const id = ContainerId.make(`new-${created}`);
      log.push(`create:${spec.name}`);
      containers.set(id, {
        id,
        name: spec.name,
        image: spec.image,
        imageId: spec.image,
        running: false,
        restarting: false,
        restartCount: 0,
        restartPolicy: spec.restartPolicy,
        watched: false,
        labels: {
          ...[...images.values()].find((image) => image.id === spec.image)?.labels,
          ...spec.labels,
        },
        env: spec.env,
        mounts: spec.mounts,
        logPath: `${spec.logDir}/${id}.log`,
        cmd: spec.cmd,
      });
      return Effect.succeed(id);
    });

  const watchedAgain = (container: FakeSelfContainer): FakeSelfContainer => ({
    ...container,
    restartCount: 0,
    watched: container.restartPolicy === "always",
  });

  const startStopped = (id: ContainerId) =>
    change(
      "start",
      id,
      (container) => watchedAgain({ ...container, running: true, restarting: false }),
      (container) => `start:${container.name}`,
    ).pipe(
      Effect.andThen(existing("start", id)),
      Effect.flatMap((container) => startHook(container)),
    );

  const engine = SelfContainers.of({
    version: hooked(
      "version",
      Effect.suspend(() => engineVersion),
    ),
    restartMonitor: hooked(
      "restartMonitor",
      Effect.suspend(() => restartMonitor),
    ),
    gatewayLogs: (engineDir) =>
      hooked(
        "gatewayLogs",
        Effect.sync(() => gateways.map((name) => `${engineDir}/${name}`)),
      ),
    storageDir: hooked("storageDir", Effect.succeed("/var/lib/containerd")),
    boundLogs: hooked("boundLogs", Effect.void),
    list: hooked(
      "list",
      Effect.sync(() => [...containers.values()]),
    ),
    pullImage: (ref) =>
      hooked(
        "pullImage",
        Effect.suspend(() => {
          const found = remote.get(ref);
          if (found === undefined) {
            return Effect.fail(
              EngineNotFound.make({ operation: "pullImage", kind: "image", id: ref }),
            );
          }
          log.push(`pull:${ref}`);
          images.set(ref, found);
          return Effect.void;
        }),
      ),
    inspect: (ref) =>
      hooked(
        "inspect",
        Effect.sync(() => Option.fromNullishOr(find(ref))),
      ),
    inspectImage: (ref) =>
      hooked(
        "inspectImage",
        Effect.sync(() =>
          Option.fromNullishOr(
            images.get(ref) ??
              [...images.values()].find(
                (image) => image.id === ref || image.repoDigests.includes(ref),
              ),
          ),
        ),
      ),
    withImageFile: Effect.fn("FakeSelfContainers.withImageFile")(function* (image, file, use) {
      yield* callHook("withImageFile");
      const source = imageFiles.get(`${image} ${file}`);
      if (source === undefined) {
        return yield* EngineNotFound.make({
          operation: "withImageFile",
          kind: "image",
          id: image,
        });
      }
      return yield* use(source);
    }),
    create: (spec) => hooked("create", create(spec)),
    start: (id) =>
      hooked(
        "start",
        Effect.flatMap(existing("start", id), (found) =>
          found.running
            ? Effect.sync(() => containers.set(id, watchedAgain(found)))
            : startStopped(id),
        ),
      ),
    stop: (id) =>
      hooked(
        "stop",
        change(
          "stop",
          id,
          (container) => ({ ...container, running: false, restarting: false, watched: false }),
          (container) => `stop:${container.name}`,
        ),
      ),
    remove: (id, { keepLog = false } = {}) =>
      hooked(
        "remove",
        change(
          "remove",
          id,
          (container) => container,
          (container) => `remove:${container.name}${keepLog ? " without its log" : ""}`,
        ).pipe(Effect.andThen(Effect.sync(() => containers.delete(id)))),
      ),
    rename: (id, name) =>
      hooked(
        "rename",
        Effect.suspend((): Effect.Effect<void, EngineFailure> => {
          const taken = find(name);
          return taken !== undefined && taken.id !== id
            ? Effect.fail(EngineConflict.make({ operation: "rename", detail: `${name} is in use` }))
            : change(
                "rename",
                id,
                ({ labels: { [REPLACES_LABEL]: _replaced, ...labels }, ...container }) => ({
                  ...container,
                  name,
                  labels,
                }),
                (container) => `rename:${container.name}->${name}`,
              );
        }),
      ),
    setRestartPolicy: (id, policy) =>
      hooked(
        "setRestartPolicy",
        change(
          "setRestartPolicy",
          id,
          (container) => ({
            ...container,
            restartPolicy: policy,
            watched: policy === "always" && (container.watched || container.running),
          }),
          (container) => `policy:${container.name}=${policy}`,
        ),
      ),
  });

  const control: Shape = {
    seed: (container) => {
      containers.set(container.id, {
        ...container,
        id: ContainerId.make(container.id),
        imageId: container.imageId ?? container.image,
        restartCount: container.restartCount ?? 0,
        restarting: container.restarting ?? false,
        watched: container.watched ?? (container.running && container.restartPolicy === "always"),
        mounts: container.mounts ?? [],
        logPath: container.logPath ?? `/srv/alloco/logs/node/${container.id}.log`,
      });
    },
    addImage: (ref, image) => {
      images.set(ref, imageOf(image));
    },
    addImageFile: (image, file, source) => {
      imageFiles.set(`${image} ${file}`, source);
    },
    removeImage: (ref) => {
      const found = images.get(ref);
      if (found === undefined) throw new Error(`no image ${ref}`);
      const user = [...containers.values()].find((container) => container.imageId === found.id);
      if (user !== undefined) throw new Error(`image ${ref} is in use by ${user.id}`);
      for (const [key, image] of images) if (image.id === found.id) images.delete(key);
    },
    addRemote: (ref, image) => {
      remote.set(ref, imageOf(image));
    },
    removeRemote: (ref) => {
      remote.delete(ref);
    },
    setVersion: (version) => {
      engineVersion = version;
    },
    setRestartMonitor: (monitor) => {
      restartMonitor = monitor;
    },
    addGateway: (name) => {
      gateways.push(name);
    },
    all: () => [...containers.values()],
    byName: (name) => [...containers.values()].find((container) => container.name === name),
    onStart: (hook) => {
      startHook = hook;
    },
    onCall: (hook) => {
      callHook = hook;
    },
    calls: () => [...log],
  };
  return { engine, control };
});

export const layer = Layer.effectContext(
  Effect.map(make, ({ engine, control }) =>
    Context.make(SelfContainers, engine).pipe(Context.add(FakeSelfContainersControl, control)),
  ),
);
