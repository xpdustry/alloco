/**
 * Live-mount inspection for volume-touching steps.
 *
 * Queries the engine for every running or paused container mounting a target volume (by volume
 * name or overlapping host bind). Allowed units are quiesced; any other writable mounter (external
 * container, a copy under a unit's labels, or unit outside the operation) blocks the step. Only the
 * container the store records for a unit counts as the unit: one it has not recorded yet blocks
 * until it is, so a copy is never mistaken for the server and left writing beside a backup. A read-only mounter
 * blocks only a restore, and only if it is a server. The node's own container never blocks. Re-checked on every step start so state is never stale.
 */
import { Ids } from "@alloco/contract";
import type { ContainerId, EngineShape, LiveMounter } from "@alloco/runtime/engine/EngineTypes.ts";
import { isStepWorker, Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import type { Recorded } from "@alloco/runtime/engine/UnitContainer.ts";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

type MounterSource = Pick<EngineShape, "installation" | "listLiveMounters">;

export interface Target {
  readonly volumeId: Ids.VolumeId;
  readonly engineVolume: string;
  readonly directory: string;
}

export interface Mounter {
  readonly volumeId: Ids.VolumeId;
  readonly containerId: ContainerId;
  readonly name: string;
  readonly state: LiveMounter["state"];
  readonly unit: Ids.UnitId | null;
  /** True when this container is the calling step's own worker left over from a restart. */
  readonly ownWorker: boolean;
  readonly readOnly: boolean;
}

export interface Policy {
  readonly operationId: Ids.OperationId;
  readonly stepIdx: number;
  /** Units the operation may stop or pause for this step. */
  readonly allowed: ReadonlySet<Ids.UnitId>;
}

class VolumeNotQuiet extends Schema.TaggedError<VolumeNotQuiet>()("VolumeNotQuiet", {
  volumeId: Schema.String,
  containers: Schema.Array(Schema.String),
}) {
  override get message() {
    return `volume ${this.volumeId} is in use by ${Arr.join(this.containers, ", ")}, which this operation may not stop. Stop ${this.containers.length === 1 ? "it" : "them"}, then retry.`;
  }
}

const isUnitId = Schema.is(Ids.UnitId);

const overlaps = (source: string, directory: string) => {
  const a = Str.endsWith("/")(source) ? source : `${source}/`;
  const b = `${directory}/`;
  return Str.startsWith(a)(b) || Str.startsWith(b)(a);
};

/** The node's own container name (`UpdateParts.nodeSpec`); exempted because it binds the volumes root. */
const NODE_CONTAINER = Config.option(Config.NonEmptyString("ALLOCO_NODE_CONTAINER"));

const describe = (mounter: Mounter) =>
  `container ${mounter.name} (${mounter.containerId.slice(0, 12)})${mounter.state === "unknown" ? " with unreadable state" : ""}`;

/**
 * Lists live containers mounting any target by engine volume name or overlapping host bind.
 * `recorded` is each unit's recorded container (`AppliedContainers.all`).
 */
export const liveMounters = Effect.fn("QuietVolume.liveMounters")(function* (
  engine: MounterSource,
  targets: ReadonlyArray<Target>,
  recorded: Recorded,
  own?: { readonly operationId: Ids.OperationId; readonly stepIdx: number },
) {
  if (targets.length === 0) return [];
  const node = yield* NODE_CONTAINER;
  const mounters = yield* engine.listLiveMounters;
  const live = Arr.filter(mounters, (container) => Option.getOrUndefined(node) !== container.name);
  const installation = engine.installation;
  const unitOf = (container: LiveMounter): Ids.UnitId | null => {
    const unit = container.labels[Label.unit];
    return isUnitId(unit) &&
      container.labels[Label.installation] === installation &&
      container.labels[Label.kind] === "server" &&
      recorded.get(unit) === container.id
      ? unit
      : null;
  };
  const isOwnWorker = (container: LiveMounter) =>
    own !== undefined &&
    container.labels[Label.installation] === installation &&
    isStepWorker(container) &&
    container.name === objectName(installation, own.operationId, String(own.stepIdx));
  return Arr.flatMap(targets, (target) =>
    Arr.filterMap(live, (container) => {
      const mounts = Arr.filter(container.mounts, (mount) =>
        mount.type === "volume"
          ? mount.name === target.engineVolume
          : mount.type === "bind" && overlaps(mount.source, target.directory),
      );
      if (mounts.length === 0) return Result.failVoid;
      return Result.succeed<Mounter>({
        volumeId: target.volumeId,
        containerId: container.id,
        name: container.name,
        state: container.state,
        unit: unitOf(container),
        ownWorker: isOwnWorker(container),
        readOnly: Arr.every(mounts, (mount) => mount.readOnly),
      });
    }),
  );
});

/** Partitions `mounters` into allowed units to quiesce and writable blockers. */
export const judge = (mounters: ReadonlyArray<Mounter>, policy: Policy) => {
  const others = Arr.filter(mounters, (mounter) => !mounter.ownWorker);
  const mayQuiesce = (mounter: Mounter) =>
    mounter.state !== "unknown" && mounter.unit !== null && policy.allowed.has(mounter.unit);
  return {
    quiesce: Arr.filter(others, mayQuiesce),
    blockers: Arr.filter(others, (mounter) => !mayQuiesce(mounter) && !mounter.readOnly),
    /** Servers that only read a volume their configuration no longer mounts. */
    readers: Arr.filterMap(others, (mounter) =>
      mounter.unit !== null && !mayQuiesce(mounter) && mounter.readOnly
        ? Result.succeed(mounter.unit)
        : Result.failVoid,
    ),
  };
};

export const refuseBlockers = (
  blockers: ReadonlyArray<Mounter>,
): Effect.Effect<void, VolumeNotQuiet> => {
  const first = blockers[0];
  return first === undefined
    ? Effect.void
    : Effect.fail(
        VolumeNotQuiet.make({
          volumeId: first.volumeId,
          containers: Arr.dedupe(Arr.map(blockers, describe)),
        }),
      );
};

/** Fails unless only the step's own worker, read-only mounters, and paused allowed units mount `targets`. */
export const requireQuiet = Effect.fn("QuietVolume.requireQuiet")(function* (
  engine: MounterSource,
  targets: ReadonlyArray<Target>,
  policy: Policy,
  recorded: Recorded,
) {
  const mounters = yield* liveMounters(engine, targets, recorded, policy);
  const { quiesce, blockers } = judge(mounters, policy);
  yield* refuseBlockers([
    ...blockers,
    ...Arr.filter(quiesce, (mounter) => mounter.state !== "paused"),
  ]);
});
