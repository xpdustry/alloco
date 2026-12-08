import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { EngineConflict, type EngineFailure, EngineNotFound } from "./Errors.ts";
import { ContainerId } from "./Objects.ts";
import {
  type EngineInfo,
  type EngineVersion,
  type ImageFound,
  type SelfContainer,
  SelfContainers,
  type SelfContainersShape,
  type SelfSpec,
} from "./SelfContainers.ts";

interface FakeSelfContainer extends SelfContainer {
  readonly networkMode?: string | undefined;
  readonly capAdd?: ReadonlyArray<string> | undefined;
  readonly usernsMode?: string | undefined;
  readonly cmd?: ReadonlyArray<string> | undefined;
}

type Operation = Exclude<
  keyof SelfContainersShape,
  "inspect" | "inspectImage" | "info" | "version" | "lastLogAt"
>;

type FakeImage = Omit<ImageFound, "labels"> & { readonly labels?: ImageFound["labels"] };

interface Shape {
  readonly seed: (
    container: Omit<
      FakeSelfContainer,
      "id" | "imageId" | "restartCount" | "restarting" | "binds" | "mounts"
    > & {
      readonly id: string;
      readonly imageId?: string;
      readonly restartCount?: number;
      readonly restarting?: boolean;
      readonly binds?: ReadonlyArray<string>;
      readonly mounts?: SelfContainer["mounts"];
    },
  ) => void;
  readonly addImage: (ref: string, image: FakeImage) => void;
  readonly removeImage: (ref: string) => void;
  readonly addRemote: (ref: string, image: FakeImage) => void;
  readonly removeRemote: (ref: string) => void;
  readonly setInfo: (info: EngineInfo) => void;
  readonly setVersion: (version: EngineVersion) => void;
  readonly setLastLogAt: (name: string, at: number | undefined) => void;
  readonly all: () => ReadonlyArray<FakeSelfContainer>;
  readonly byName: (name: string) => FakeSelfContainer | undefined;
  readonly onStart: (hook: (container: FakeSelfContainer) => Effect.Effect<void>) => void;
  readonly onCall: (hook: (operation: keyof SelfContainersShape) => Effect.Effect<void>) => void;
  readonly calls: () => ReadonlyArray<string>;
}

export class FakeSelfContainersControl extends Context.Service<FakeSelfContainersControl, Shape>()(
  "alloco/engine/FakeSelfContainersControl",
) {}

const make = Effect.sync(() => {
  const containers = new Map<string, FakeSelfContainer>();
  const images = new Map<string, ImageFound>();
  const remote = new Map<string, ImageFound>();
  let engineInfo: EngineInfo = {
    cgroupVersion: "2",
    securityOptions: ["name=seccomp,profile=builtin", "name=cgroupns"],
    rootDir: "/var/lib/docker",
  };
  let engineVersion: EngineVersion = { version: "29.1.0", apiVersion: "1.54" };
  const lastLogs = new Map<string, number>();
  const imageOf = (image: FakeImage): ImageFound => ({ ...image, labels: image.labels ?? {} });
  const log: Array<string> = [];
  let startHook: (container: FakeSelfContainer) => Effect.Effect<void> = () => Effect.void;
  let callHook: (operation: keyof SelfContainersShape) => Effect.Effect<void> = () => Effect.void;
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
        labels: {
          ...[...images.values()].find((image) => image.id === spec.image)?.labels,
          ...spec.labels,
        },
        env: spec.env,
        binds: spec.binds,
        mounts: spec.mounts ?? [],
        networkMode: spec.networkMode,
        capAdd: spec.capAdd,
        usernsMode: spec.usernsMode,
        cmd: spec.cmd,
      });
      return Effect.succeed(id);
    });

  const startStopped = (id: ContainerId) =>
    change(
      "start",
      id,
      (container) => ({ ...container, running: true, restarting: false, restartCount: 0 }),
      (container) => `start:${container.name}`,
    ).pipe(
      Effect.andThen(existing("start", id)),
      Effect.flatMap((container) => startHook(container)),
    );

  const engine = SelfContainers.of({
    version: hooked(
      "version",
      Effect.sync(() => engineVersion),
    ),
    info: hooked(
      "info",
      Effect.sync(() => engineInfo),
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
    lastLogAt: (id) =>
      hooked(
        "lastLogAt",
        Effect.suspend(() => {
          const found = containers.get(id);
          return found === undefined
            ? Effect.fail(EngineNotFound.make({ operation: "logs", kind: "container", id }))
            : Effect.succeed(Option.fromNullishOr(lastLogs.get(found.name)));
        }),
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
    create: (spec) => hooked("create", create(spec)),
    start: (id) =>
      hooked(
        "start",
        Effect.flatMap(existing("start", id), (found) =>
          found.running ? Effect.void : startStopped(id),
        ),
      ),
    stop: (id) =>
      hooked(
        "stop",
        change(
          "stop",
          id,
          (container) => ({ ...container, running: false, restarting: false }),
          (container) => `stop:${container.name}`,
        ),
      ),
    remove: (id) =>
      hooked(
        "remove",
        change(
          "remove",
          id,
          (container) => container,
          (container) => `remove:${container.name}`,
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
                (container) => ({ ...container, name }),
                (container) => `rename:${container.name}->${name}`,
              );
        }),
      ),
    setRestartPolicy: (id, policy) =>
      hooked(
        "setRestartPolicy",
        Effect.flatMap(
          existing("setRestartPolicy", id),
          (found): Effect.Effect<void, EngineFailure> =>
            // Docker rejects container updates while the container is restarting.
            found.restarting
              ? Effect.fail(
                  EngineConflict.make({
                    operation: "setRestartPolicy",
                    detail: `Cannot update container ${id}: container not running`,
                  }),
                )
              : change(
                  "setRestartPolicy",
                  id,
                  (container) => ({ ...container, restartPolicy: policy }),
                  (container) => `policy:${container.name}=${policy}`,
                ),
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
        binds: container.binds ?? [],
        mounts: container.mounts ?? [],
      });
    },
    addImage: (ref, image) => {
      images.set(ref, imageOf(image));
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
    setInfo: (info) => {
      engineInfo = info;
    },
    setVersion: (version) => {
      engineVersion = version;
    },
    setLastLogAt: (name, at) => {
      if (at === undefined) lastLogs.delete(name);
      else lastLogs.set(name, at);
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
