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
  readonly cmd?: SelfSpec["cmd"];
}

type Hooked = keyof SelfContainersShape;
type FakeImage = Omit<ImageFound, "labels"> & Partial<Pick<ImageFound, "labels">>;
/** `watched` defaults to what a start under its policy leaves. */
type Seed = Pick<
  FakeSelfContainer,
  "name" | "image" | "env" | "running" | "restartPolicy" | "labels"
> &
  Partial<Omit<FakeSelfContainer, "id">> & { readonly id: string };

/** On a start under its policy. */
const watchedAgain = (container: FakeSelfContainer): FakeSelfContainer => ({
  ...container,
  restartCount: 0,
  watched: container.restartPolicy === "always",
});

const make = () => {
  const containers = new Map<string, FakeSelfContainer>();
  const images = new Map<string, ImageFound>();
  const imageFiles = new Map<string, string>();
  const remote = new Map<string, ImageFound>();
  const gateways: Array<string> = [];
  const log: Array<string> = [];
  let version: Effect.Effect<string, EngineFailure> = Effect.succeed("2.4.4");
  let restartMonitor: Effect.Effect<void, EngineFailure> = Effect.void;
  let startHook: (container: FakeSelfContainer) => Effect.Effect<void, EngineFailure> = () =>
    Effect.void;
  let callHook: (operation: Hooked) => Effect.Effect<void, EngineFailure> = () => Effect.void;
  let created = 0;

  const hooked = <A>(operation: Hooked, effect: () => Effect.Effect<A, EngineFailure>) =>
    Effect.andThen(
      Effect.suspend(() => callHook(operation)),
      Effect.suspend(effect),
    );
  const all = () => Array.from(containers.values());
  const find = (ref: string) =>
    containers.get(ref) ?? all().find((container) => container.name === ref);
  const imageBy = (ref: string) =>
    images.get(ref) ??
    Array.from(images.values()).find(({ id, repoDigests }) => [id, ...repoDigests].includes(ref));
  const missing = (operation: Hooked, kind: "container" | "image", id: string) =>
    EngineNotFound.make({ operation, kind, id });

  /** Changes a container and says so in the log. */
  const change = (
    operation: Hooked,
    id: ContainerId,
    entry: (container: FakeSelfContainer) => string,
    update: (container: FakeSelfContainer) => FakeSelfContainer,
  ) =>
    hooked(operation, () => {
      const found = containers.get(id);
      if (found === undefined) return missing(operation, "container", id);
      log.push(entry(found));
      containers.set(id, update(found));
      return Effect.void;
    });

  const engine = SelfContainers.of({
    version: hooked("version", () => version),
    restartMonitor: hooked("restartMonitor", () => restartMonitor),
    storageDir: hooked("storageDir", () => Effect.succeed("/var/lib/containerd")),
    boundLogs: hooked("boundLogs", () => Effect.void),
    gatewayLogs: (engineDir) =>
      hooked("gatewayLogs", () => Effect.succeed(gateways.map((name) => `${engineDir}/${name}`))),
    list: hooked("list", () => Effect.succeed(all())),
    inspect: (ref) => hooked("inspect", () => Effect.succeed(Option.fromNullishOr(find(ref)))),
    inspectImage: (ref) =>
      hooked("inspectImage", () => Effect.succeed(Option.fromNullishOr(imageBy(ref)))),
    pullImage: (ref) =>
      hooked("pullImage", () => {
        const found = remote.get(ref);
        if (found === undefined) return missing("pullImage", "image", ref);
        log.push(`pull:${ref}`);
        images.set(ref, found);
        return Effect.void;
      }),
    withImageFile: Effect.fn("FakeSelfContainers.withImageFile")(function* (image, file, use) {
      yield* callHook("withImageFile");
      const source = imageFiles.get(`${image} ${file}`);
      if (source === undefined) return yield* missing("withImageFile", "image", image);
      return yield* use(source);
    }),
    create: ({ logDir, ...spec }) =>
      hooked("create", () => {
        if (find(spec.name) !== undefined) {
          return EngineConflict.make({ operation: "create", detail: "name in use" });
        }
        const image = imageBy(spec.image);
        if (image === undefined) return missing("create", "image", spec.image);
        created += 1;
        const id = ContainerId.make(`new-${created}`);
        log.push(`create:${spec.name}`);
        containers.set(id, {
          ...spec,
          id,
          imageId: spec.image,
          running: false,
          restarting: false,
          restartCount: 0,
          watched: false,
          labels: { ...image.labels, ...spec.labels },
          logPath: `${logDir}/${id}.log`,
        });
        return Effect.succeed(id);
      }),
    start: (id) =>
      hooked("start", () => {
        const found = containers.get(id);
        if (found === undefined) return missing("start", "container", id);
        const started = watchedAgain({ ...found, running: true, restarting: false });
        containers.set(id, found.running ? watchedAgain(found) : started);
        if (found.running) return Effect.void;
        log.push(`start:${found.name}`);
        return startHook(started);
      }),
    stop: (id) =>
      change(
        "stop",
        id,
        ({ name }) => `stop:${name}`,
        (container) => ({ ...container, running: false, restarting: false, watched: false }),
      ),
    remove: (id, { keepLog = false } = {}) =>
      change(
        "remove",
        id,
        ({ name }) => `remove:${name}${keepLog ? " without its log" : ""}`,
        (container) => container,
      ).pipe(Effect.andThen(Effect.sync(() => containers.delete(id)))),
    rename: (id, name) =>
      Effect.suspend(() => {
        const taken = find(name);
        if (taken !== undefined && taken.id !== id) {
          return EngineConflict.make({ operation: "rename", detail: `${name} is in use` });
        }
        return change(
          "rename",
          id,
          (container) => `rename:${container.name}->${name}`,
          ({ labels: { [REPLACES_LABEL]: _replaced, ...labels }, ...container }) => ({
            ...container,
            name,
            labels,
          }),
        );
      }),
    setRestartPolicy: (id, restartPolicy) =>
      change(
        "setRestartPolicy",
        id,
        ({ name }) => `policy:${name}=${restartPolicy}`,
        (container) => ({
          ...container,
          restartPolicy,
          watched: restartPolicy === "always" && (container.watched || container.running),
        }),
      ),
  });

  const control = {
    seed: (container: Seed) => {
      const { id, image, running, restartPolicy } = container;
      containers.set(id, {
        imageId: image,
        restartCount: 0,
        restarting: false,
        watched: running && restartPolicy === "always",
        mounts: [],
        logPath: `/srv/alloco/logs/node/${id}.log`,
        ...container,
        id: ContainerId.make(id),
      });
    },
    addImage: (ref: string, image: FakeImage) => {
      images.set(ref, { labels: {}, ...image });
    },
    /** Gives an image a file, whose content is that of `source` on this host. */
    addImageFile: (image: string, file: string, source: string) => {
      imageFiles.set(`${image} ${file}`, source);
    },
    addRemote: (ref: string, image: FakeImage) => {
      remote.set(ref, { labels: {}, ...image });
    },
    removeRemote: (ref: string) => {
      remote.delete(ref);
    },
    setVersion: (answer: typeof version) => {
      version = answer;
    },
    setRestartMonitor: (answer: typeof restartMonitor) => {
      restartMonitor = answer;
    },
    /** Adds a gateway whose log is `name` in its engine directory. */
    addGateway: (name: string) => {
      gateways.push(name);
    },
    all,
    byName: (name: string) => all().find((container) => container.name === name),
    onStart: (hook: typeof startHook) => {
      startHook = hook;
    },
    onCall: (hook: typeof callHook) => {
      callHook = hook;
    },
    calls: (): ReadonlyArray<string> => [...log],
  };
  return { engine, control };
};

export class FakeSelfContainersControl extends Context.Service<
  FakeSelfContainersControl,
  ReturnType<typeof make>["control"]
>()("alloco/engine/FakeSelfContainersControl") {}

export const layer = Layer.effectContext(
  Effect.sync(() => {
    const { engine, control } = make();
    return Context.make(SelfContainers, engine).pipe(
      Context.add(FakeSelfContainersControl, control),
    );
  }),
);
