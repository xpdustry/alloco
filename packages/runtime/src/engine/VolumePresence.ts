/** Proof that a volume is there: no container starts on an engine volume that was not looked up. */
import type { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EngineBadRequest } from "./EngineErrors.ts";
import type {
  ContainerCreateSpec,
  EngineShape,
  Mount,
  RuntimeContainer,
  VolumeCreateSpec,
} from "./EngineTypes.ts";
import { carries, Label, type Labels } from "./Labels.ts";

export class VolumeLost extends Schema.TaggedError<VolumeLost>()("VolumeLost", {
  engineVolume: Schema.String,
  volumeId: Schema.NullOr(Schema.String),
}) {
  override get message() {
    const which = this.volumeId === null ? "" : `volume ${this.volumeId}'s `;
    return `${which}engine volume ${this.engineVolume} is lost; it is never recreated empty`;
  }
}

class VolumeUnprepared extends Schema.TaggedError<VolumeUnprepared>()("VolumeUnprepared", {
  volumeId: Schema.String,
}) {}

export const Preparation = Schema.Struct({
  engineVolume: Schema.optionalKey(Schema.String),
  seed: Schema.optionalKey(Schema.Literals(["started", "done", "skipped"])),
  handOver: Schema.optionalKey(Schema.Boolean),
  permissions: Schema.optionalKey(Schema.Literals(["done", "skipped"])),
});
type Preparation = typeof Preparation.Type;

export const isPrepared = (
  done: Preparation,
): done is Preparation & { readonly engineVolume: string } =>
  done.engineVolume !== undefined &&
  done.seed !== "started" &&
  done.handOver === true &&
  done.permissions !== undefined;

type VolumeKind = VolumeCreateSpec["kind"];

/** The private field makes it nominal: only this module can say that a volume is there. */
class PresentVolume<K extends VolumeKind> {
  readonly #found: { readonly kind: K; readonly installation: string; readonly name: string };
  constructor(kind: K, installation: string, name: string) {
    this.#found = { kind, installation, name };
  }
  get kind() {
    return this.#found.kind;
  }
  get name() {
    return this.#found.name;
  }
  get installation() {
    return this.#found.installation;
  }
}

/** One that a server can start on: seeded, and handed over to its user. */
class PreparedVolume extends PresentVolume<"volume"> {
  readonly #volumeId: Ids.VolumeId;
  constructor({ installation, name }: PresentVolume<"volume">, volumeId: Ids.VolumeId) {
    super("volume", installation, name);
    this.#volumeId = volumeId;
  }
  get volumeId() {
    return this.#volumeId;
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
type Planned = Extract<Mount, { readonly type: "volume" }>;
export type OtherMount = Exclude<Mount, Planned>;

const present = <K extends VolumeKind>(
  engine: EngineShape,
  kind: K,
  name: string,
  expected: Labels,
  volumeId: Ids.VolumeId | null = null,
) => {
  const { installation } = engine;
  const lost = VolumeLost.make({ engineVolume: name, volumeId });
  const labels = { [Label.installation]: installation, [Label.kind]: kind, ...expected };
  return engine.inspectVolume(name).pipe(
    Effect.catchTags({ EngineNotFound: () => Effect.fail(lost) }),
    Effect.flatMap((found) =>
      found.name === name && carries(found.labels, labels)
        ? Effect.succeed(new PresentVolume(kind, installation, name))
        : Effect.fail(lost),
    ),
  );
};

export const ownedVolume = (engine: EngineShape, name: string, volumeId: Ids.VolumeId) =>
  present(engine, "volume", name, { [Label.volume]: volumeId }, volumeId);

export const isPresent = (engine: EngineShape, name: string, volumeId: Ids.VolumeId) =>
  ownedVolume(engine, name, volumeId).pipe(
    Effect.as(true),
    Effect.catchTags({ VolumeLost: () => Effect.succeed(false) }),
  );

export const preparedMount = Effect.fn("VolumePresence.preparedMount")(function* (
  engine: EngineShape,
  mount: {
    readonly volumeId: Ids.VolumeId;
    readonly preparation: Preparation;
    readonly target: string;
    readonly readOnly: boolean;
  },
) {
  const { volumeId, preparation, target, readOnly } = mount;
  if (!isPrepared(preparation)) return yield* VolumeUnprepared.make({ volumeId });
  const found = yield* ownedVolume(engine, preparation.engineVolume, volumeId);
  const volume = new PreparedVolume(found, volumeId);
  return { type: "volume", volume, target, readOnly } satisfies PreparedMount;
});

const checkMounts = <V, E>(
  mounts: ReadonlyArray<Mount>,
  check: (mount: Planned) => Effect.Effect<V, E>,
) =>
  Effect.forEach(
    mounts,
    (mount): Effect.Effect<OtherMount | VolumeMount<V>, E> => {
      if (mount.type !== "volume") return Effect.succeed(mount);
      const { name: _name, volumeId: _volumeId, ...fields } = mount;
      return Effect.map(check(mount), (volume) => ({ ...fields, volume }));
    },
    { concurrency: 1 },
  );

export const gatewayMounts = (engine: EngineShape, mounts: ReadonlyArray<Mount>) =>
  checkMounts(mounts, ({ name }) => present(engine, "gateway-volume", name, {}));

const recipeVolume = (engine: EngineShape, name: string, operation: Ids.OperationId) =>
  present(engine, "recipe-volume", name, { [Label.operation]: operation });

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
  checkMounts(
    request.mounts,
    ({ name, volumeId = request.volume }): ReturnType<typeof present<"volume" | "recipe-volume">> =>
      volumeId === undefined
        ? recipeVolume(engine, name, request.operationId)
        : ownedVolume(engine, name, volumeId),
  );

/** The spec with its volumes by name, for the engine of `installation`. */
export const backendSpec = Effect.fn("VolumePresence.backendSpec")(function* (
  installation: string,
  { mounts, ...spec }: RuntimeContainer,
) {
  const isForeign = mounts?.some(
    (each) => each.type === "volume" && each.volume.installation !== installation,
  );
  if (isForeign === true) {
    return yield* EngineBadRequest.make({
      operation: "create container",
      detail: "The volume belongs to a different installation.",
    });
  }
  const named = mounts?.map((mount): Mount => {
    if (mount.type !== "volume") return mount;
    const { volume, ...fields } = mount;
    return { ...fields, name: volume.name };
  });
  const made: ContainerCreateSpec = { ...spec, ...(named === undefined ? {} : { mounts: named }) };
  return made;
});
