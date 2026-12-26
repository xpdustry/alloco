import type { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EngineBadRequest, EngineNotFound } from "./EngineErrors.ts";
import type {
  ContainerCreateSpec,
  EngineShape,
  Mount,
  RuntimeContainer,
  VolumeCreateSpec,
} from "./EngineTypes.ts";
import { Label, type Labels, carries } from "./Labels.ts";

export class VolumeLost extends Schema.TaggedError<VolumeLost>()("VolumeLost", {
  engineVolume: Schema.String,
  volumeId: Schema.NullOr(Schema.String),
  refused: EngineNotFound.fields.refused,
}) {
  override get message() {
    const { volumeId, refused } = this;
    if (volumeId === null) {
      return `The engine volume ${this.engineVolume} is lost. Alloco never makes it again empty.`;
    }
    const where = refused === undefined ? "in its directory" : `at ${refused.directory}`;
    return `The files of volume ${volumeId} are not ${where}. The disk they are on is probably not mounted. Alloco did not delete them. Mount the disk and try again. If you moved the files, or the volume is empty on purpose, run: alloco volume accept-directory ${volumeId}`;
  }
}

export const Preparation = Schema.Struct({
  engineVolume: Schema.optionalKey(Schema.String),
  seed: Schema.optionalKey(Schema.Literals(["started", "done", "skipped"])),
  handOver: Schema.optionalKey(Schema.Boolean),
  permissions: Schema.optionalKey(Schema.Literals(["done", "skipped"])),
});

export const isPrepared = (
  done: typeof Preparation.Type,
): done is typeof Preparation.Type & { readonly engineVolume: string } =>
  done.engineVolume !== undefined &&
  done.seed !== "started" &&
  done.handOver === true &&
  done.permissions !== undefined;

type VolumeKind = VolumeCreateSpec["kind"];

class PresentVolume<K extends VolumeKind> {
  readonly kind: K;
  readonly #name: string;
  readonly #installation: string;

  constructor(kind: K, installation: string, name: string) {
    this.kind = kind;
    this.#name = name;
    this.#installation = installation;
  }

  get name() {
    return this.#name;
  }
  get installation() {
    return this.#installation;
  }
}

class PreparedVolume {
  readonly #present: PresentVolume<"volume">;
  readonly volumeId: Ids.VolumeId;
  constructor(present: PresentVolume<"volume">, volumeId: Ids.VolumeId) {
    this.volumeId = volumeId;
    this.#present = present;
  }
  get name() {
    return this.#present.name;
  }
  get installation() {
    return this.#present.installation;
  }
}

export type { PresentVolume, PreparedVolume };

export interface VolumeMount<V> {
  readonly type: "volume";
  readonly volume: V;
  readonly target: string;
  readonly readOnly?: boolean;
}

export type PreparedMount = VolumeMount<PreparedVolume>;
export type OtherMount = Exclude<Mount, { readonly type: "volume" }>;

const present = <K extends VolumeKind>(
  engine: EngineShape,
  kind: K,
  name: string,
  expected: Labels,
  volumeId: Ids.VolumeId | null,
) => {
  const lost = ({ refused }: Pick<EngineNotFound, "refused"> = {}) =>
    VolumeLost.make({
      engineVolume: name,
      volumeId,
      ...(refused === undefined ? {} : { refused }),
    });
  return engine.inspectVolume(name).pipe(
    Effect.flatMap((found) =>
      found.name === name &&
      carries(found.labels, {
        [Label.installation]: engine.installation,
        [Label.kind]: kind,
        ...expected,
      })
        ? Effect.succeed(new PresentVolume(kind, engine.installation, name))
        : Effect.fail(lost()),
    ),
    Effect.catchTags({ EngineNotFound: (error) => Effect.fail(lost(error)) }),
  );
};

export const ownedVolume = (engine: EngineShape, name: string, volumeId: Ids.VolumeId) =>
  present(engine, "volume", name, { [Label.volume]: volumeId }, volumeId);

export const isPresent = (engine: EngineShape, name: string, volumeId: Ids.VolumeId) =>
  ownedVolume(engine, name, volumeId).pipe(
    Effect.as(true),
    Effect.catchTags({ VolumeLost: () => Effect.succeed(false) }),
  );

class VolumeUnprepared extends Schema.TaggedError<VolumeUnprepared>()("VolumeUnprepared", {
  volumeId: Schema.String,
}) {}

export const preparedMount = Effect.fn("VolumePresence.preparedMount")(function* (
  engine: EngineShape,
  mount: {
    readonly volumeId: Ids.VolumeId;
    readonly preparation: typeof Preparation.Type;
    readonly target: string;
    readonly readOnly: boolean;
  },
) {
  const { volumeId, preparation, target, readOnly } = mount;
  if (!isPrepared(preparation)) return yield* VolumeUnprepared.make({ volumeId });
  const found = yield* ownedVolume(engine, preparation.engineVolume, volumeId);
  const checked: PreparedMount = {
    type: "volume",
    volume: new PreparedVolume(found, volumeId),
    target,
    readOnly,
  };
  return checked;
});

type Planned = Extract<Mount, { readonly type: "volume" }>;

const checkMounts = <K extends VolumeKind>(
  mounts: ReadonlyArray<Mount>,
  check: (mount: Planned) => ReturnType<typeof present<K>>,
) =>
  Effect.forEach(
    mounts,
    Effect.fnUntraced(function* (mount) {
      if (mount.type !== "volume") return mount;
      const volume = yield* check(mount);
      const { target, readOnly } = mount;
      return {
        type: "volume" as const,
        volume,
        target,
        ...(readOnly === undefined ? {} : { readOnly }),
      };
    }),
    { concurrency: 1 },
  );

export const gatewayMounts = (engine: EngineShape, mounts: ReadonlyArray<Mount>) =>
  checkMounts(mounts, ({ name }) => present(engine, "gateway-volume", name, {}, null));

const recipeVolume = (engine: EngineShape, name: string, operation: Ids.OperationId) =>
  present(engine, "recipe-volume", name, { [Label.operation]: operation }, null);

export const recipeMounts = (
  engine: EngineShape,
  mounts: ReadonlyArray<Mount>,
  operation: Ids.OperationId,
) => checkMounts(mounts, ({ name }) => recipeVolume(engine, name, operation));

export const workerMounts = (
  engine: EngineShape,
  request: {
    readonly mounts: ReadonlyArray<Mount>;
    readonly volume?: Ids.VolumeId | undefined;
    readonly operationId: Ids.OperationId;
  },
) =>
  checkMounts<"volume" | "recipe-volume">(request.mounts, (mount) => {
    const id = mount.volumeId ?? request.volume;
    return id === undefined
      ? recipeVolume(engine, mount.name, request.operationId)
      : ownedVolume(engine, mount.name, id);
  });

export const backendSpec = (installation: string, { mounts, ...spec }: RuntimeContainer) => {
  if (mounts === undefined) return Effect.succeed<ContainerCreateSpec>(spec);
  if (
    mounts.some((mount) => mount.type === "volume" && mount.volume.installation !== installation)
  ) {
    return Effect.fail(
      EngineBadRequest.make({
        operation: "create container",
        detail: "The volume belongs to a different installation.",
      }),
    );
  }
  return Effect.succeed<ContainerCreateSpec>({
    ...spec,
    mounts: mounts.map((mount): Mount => {
      if (mount.type !== "volume") return mount;
      const { volume, ...fields } = mount;
      return { ...fields, name: volume.name };
    }),
  });
};
