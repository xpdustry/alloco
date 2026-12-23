/**
 * Journaled operation steps for volume preparation: directory/quota setup, bind-backed engine
 * volume creation, optional image seeding, and two-pass ownership handover.
 *
 * Each phase records completion on the allocation and never re-runs, ensuring volumes already in
 * use are never re-chowned.
 */
import { FileMode, Access, type Events, Ids } from "@alloco/contract";
import { OperationSteps } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import type { Principal } from "#access/PrincipalLoader.ts";
import { Registries } from "#catalog/Registries.ts";
import { Engine } from "#engine/Engine.ts";
import * as Hardening from "#engine/Hardening.ts";
import { Label, objectName } from "#engine/Labels.ts";
import { requirePresent } from "#engine/VolumePresence.ts";
import { resourceChanged } from "#events/Drafts.ts";
import { Host } from "#host/Host.ts";
import { remapGid, remapUid } from "#host/Ownership.ts";
import { inodeCapOf } from "#host/ProjectQuota.ts";
import { QuotaGuard } from "#host/QuotaGuard.ts";
import { StepFailed } from "#ops/Errors.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as Steps from "#ops/Steps.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";
import type { WorkerDiskCapReached, WorkerFailed } from "#worker/Errors.ts";

import { SeedCapExceeded, SeedFailed } from "./Errors.ts";
import * as QuietVolume from "./QuietVolume.ts";
import { ownershipIn } from "./VolumeOwnership.ts";
import {
  DEFAULT_BLOCK_BYTES,
  emptyRoomOf,
  fetchVolume,
  type Preparation as Done,
  recordPreparation,
  remapOffsetOf,
  type VolumeOwner,
  type VolumeRecord,
} from "./VolumeRows.ts";
import { Volumes } from "./Volumes.ts";

const VOLUME_DIRECTORY = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
});

export const PREPARATION_STEPS = OperationSteps.VOLUME;

/**
 * Image source for initial volume seeding, pinned to the immutable digest from the unit's spec.
 * Only a path the image declares a `VOLUME` seeds; any other mount starts empty.
 */
export interface SeedSource {
  readonly unitId: Ids.UnitId;
  readonly path: string;
  /** Seeds only if `path` exists in the image (matches Docker's volume copy-up behavior). */
  readonly optional?: boolean | undefined;
  /** Step tag of an earlier resolve step in this operation when an edit's new image is not yet committed. */
  readonly pinnedBy?: string | undefined;
}

export interface PrepareOptions {
  readonly workerImage: string;
  readonly seed?: SeedSource | undefined;
}

const VolumeInput = Schema.Struct({ volumeId: Ids.VolumeId, workerImage: Schema.String });
const SeedInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  workerImage: Schema.String,
  unitId: Ids.UnitId,
  path: Schema.String,
  optional: Schema.optionalKey(Schema.Boolean),
  pinnedBy: Schema.optionalKey(Schema.String),
});

const seedInput = (seed: SeedSource) => ({
  unitId: seed.unitId,
  path: seed.path,
  ...(seed.optional === true ? { optional: true } : {}),
  ...(seed.pinnedBy === undefined ? {} : { pinnedBy: seed.pinnedBy }),
});

const SEED_IMAGE = "/image";

/**
 * Returns true when all preparation phases finished. Mounting before preparation completes would
 * cause Docker to auto-create an unlabeled root-owned volume. An incomplete seed (`"started"`) is
 * not prepared and must re-run.
 */
export const isPrepared = (
  done: Pick<Done, "engineVolume" | "seed" | "handOver" | "permissions">,
) =>
  done.engineVolume !== undefined &&
  done.seed !== "started" &&
  done.handOver === true &&
  done.permissions !== undefined;

const ImageRow = Schema.Struct({ image_digest: Schema.String });
/** Subset of `lifecycle/UnitSteps.ts` (`Resolved`) written by the resolve step checkpoint. */
const PinnedState = Schema.Struct({ imageDigest: Schema.String });
const decodePinned = Schema.decodeUnknownOption(PinnedState);

const recordedImageOf = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT s.image_digest FROM unit u JOIN effective_spec s ON s.id = u.desired_spec_id
      WHERE u.id = ${unit} AND u.deleted_at IS NULL
    `.pipe(Rows.oneOption(ImageRow), Effect.map(Option.map((row) => row.image_digest))),
  );

const seedImageOf = (operationId: Ids.OperationId, input: typeof SeedInput.Type) =>
  input.pinnedBy === undefined
    ? recordedImageOf(input.unitId)
    : Effect.map(
        Journal.stepStateByTag(operationId, input.pinnedBy),
        Option.flatMap((state) => Option.map(decodePinned(state), (pinned) => pinned.imageDigest)),
      );

export const preparationSteps = (
  volume: Ids.VolumeId,
  options: PrepareOptions,
): ReadonlyArray<Steps.StepDefinition> => {
  const base = { volumeId: volume, workerImage: options.workerImage };
  return [
    { tag: PREPARATION_STEPS.allocate, input: base },
    ...(options.seed === undefined
      ? []
      : [
          {
            tag: PREPARATION_STEPS.seed,
            input: {
              volumeId: volume,
              workerImage: options.workerImage,
              ...seedInput(options.seed),
            },
          },
        ]),
    { tag: PREPARATION_STEPS.handOver, input: base },
    { tag: PREPARATION_STEPS.permissions, input: base },
  ];
};

export const prepare = Effect.fn("VolumeProvisioner.prepare")(function* (
  principal: Principal,
  volume: VolumeRecord,
  options: PrepareOptions,
) {
  const operationRunner = yield* OperationRunner;
  return yield* operationRunner.submit(
    principal,
    "volume.create",
    { project: volume.projectId },
    {
      kind: "volume.prepare",
      scope: Access.projectScope(volume.projectId),
      steps: preparationSteps(volume.id, options),
      locks: [Locks.volumeLock(volume.id)],
      refs: { volumeId: volume.id },
      input: { volumeId: volume.id },
    },
  );
});

const permissionsScript = (gid: number, volume = "/v") =>
  Arr.join(
    [
      `find ${volume} -type d -exec chmod u+rwx,g+rwxs {} +`,
      `find ${volume} -type f -exec chmod g+rw {} +`,
      `setfacl -R -P -m g:${gid}:rwX,m::rwX ${volume}`,
      `find ${volume} -type d -exec setfacl -m d:g:${gid}:rwX,d:m::rwX {} +`,
    ],
    "\n",
  );

interface Shape {
  readonly steps: Readonly<Record<string, Steps.StepHandler>>;
}

export class VolumeProvisioner extends Context.Service<VolumeProvisioner, Shape>()(
  "alloco/storage/VolumeProvisioner",
) {}

export interface Options {
  readonly volumesDir?: string;
  /**
   * Engine `userns-remap` offset: host volume directories use remapped UIDs/GIDs while worker
   * specs keep container-namespace IDs.
   */
  readonly usernsRemapOffset?: number;
}

const make = Effect.fn("VolumeProvisioner.make")(function* (options: Options = {}) {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const registries = yield* Registries;
  const host = yield* Host;
  const quotaGuard = yield* QuotaGuard;
  const volumes = yield* Volumes;
  const offset = yield* remapOffsetOf(options.usernsRemapOffset);

  const load = Effect.fn("VolumeProvisioner.load")(function* (volumeId: Ids.VolumeId) {
    const volume = yield* readDb.read(fetchVolume(volumeId));
    if (volume.allocation === null) {
      return yield* StepFailed.make({ reason: `volume ${volumeId} has no active allocation` });
    }
    if (volume.owner === null) {
      return yield* StepFailed.make({
        reason: `volume ${volumeId} has no owner until a server mounts it`,
      });
    }
    return { volume, owner: volume.owner, allocation: volume.allocation };
  });

  const requireUnmounted = (
    context: Steps.StepContext,
    volume: VolumeRecord,
    engineVolume: string,
    directory: string,
  ) =>
    QuietVolume.requireQuiet(
      engine,
      [{ volumeId: volume.id, engineVolume, directory }],
      { operationId: context.operationId, stepIdx: context.stepIdx, allowed: new Set() },
      // With no unit allowed every writer blocks, whichever unit it serves.
      new Map(),
    );

  const record = (
    context: Steps.StepContext,
    allocation: Ids.AllocationId,
    done: Done,
    events: ReadonlyArray<Events.EventDraft> = [],
  ) =>
    context.commitStepData(
      Effect.as(recordPreparation(allocation, done), { result: undefined, events }),
    );

  const hostOwner = (owner: VolumeOwner) => ({
    uid: remapUid(owner.uid, offset),
    gid: remapGid(owner.gid, offset),
  });

  const allocate = Steps.define(VolumeInput, {
    run: Effect.fn("VolumeProvisioner.allocate")(function* (context, input) {
      const { volume, owner, allocation } = yield* load(input.volumeId);
      const done = allocation.preparation;
      const dir = allocation.directory;
      if (done.directory !== true) {
        yield* host.ensureVolumeDir(dir, { ...hostOwner(owner), mode: VOLUME_DIRECTORY });
        yield* record(context, allocation.id, { directory: true });
      }
      if (done.quota === undefined) {
        const verdict = yield* quotaGuard.firstVerdict;
        if (Option.isNone(verdict)) {
          return yield* StepFailed.make({
            reason:
              "the seccomp guard probe has not answered, so whether this volume gets a hard quota is not known yet: retry once Node › Health has run",
          });
        }
        const quota =
          !verdict.value || allocation.quotaProjectId === null
            ? ("soft" as const)
            : yield* host
                .setVolumeQuota(dir, {
                  projectId: allocation.quotaProjectId,
                  bytesCap: volume.capBytes,
                  inodesCap: inodeCapOf(volume.capBytes),
                })
                .pipe(
                  Effect.as("hard" as const),
                  Effect.catchTags({ QuotaUnavailable: () => Effect.succeed("soft" as const) }),
                );
        // The volume's view shows which quota it got.
        const now = yield* Clock.currentTimeMillis;
        const changed = resourceChanged({
          scope: Access.projectScope(volume.projectId),
          resourceId: volume.id,
          revision: volume.revision,
          kind: "volume",
          now,
        });
        yield* record(
          context,
          allocation.id,
          quota === "hard"
            ? { quota, appliedCapBytes: volume.capBytes, appliedCapRevision: volume.revision }
            : { quota },
          [changed],
        );
      }
      // Propagate any cap update committed while this step ran, serialized with `updateCap`.
      yield* volumes.reconcileQuota(volume.id);
      if (done.engineVolume !== undefined) {
        yield* requirePresent(engine, done.engineVolume, volume.id);
        return;
      }
      const name = objectName(engine.installation, volume.id);
      yield* engine.createVolume({
        name,
        kind: "volume",
        device: dir,
        labels: {
          [Label.volume]: volume.id,
          [Label.project]: volume.projectId,
          [Label.organisation]: volume.organisationId,
        },
      });
      yield* record(context, allocation.id, { engineVolume: name });
    }),
  });

  const seedFailure = (
    input: typeof SeedInput.Type,
    room: ReturnType<typeof emptyRoomOf>,
    failure: WorkerFailed | WorkerDiskCapReached,
  ) => {
    const said = Option.getOrUndefined(AllocoWorker.resultOf(failure.logs));
    if (said?.status === "refused") {
      return SeedFailed.make({ path: input.path, reason: said.detail ?? "refused" });
    }
    if (said?.status !== "disk_full") return failure;
    const inodes = said.footprint?.inodes ?? 0;
    return inodes > room.inodes
      ? SeedCapExceeded.make({ resource: "entries", cap: room.inodes + 1 })
      : SeedCapExceeded.make({ resource: "bytes", cap: room.bytes + room.blockBytes });
  };

  const leftBehind = (path: string) =>
    StepFailed.make({
      reason: `an earlier seed left part of the image's files in the volume, and its image no longer has ${path} to seed it again from: delete the volume and create it again`,
    });

  /**
   * Seeds the volume from the read-only image mount using an offline worker running as root with
   * `DAC_OVERRIDE` (to read restricted image files) and `CHOWN` (to set volume ownership). The
   * worker checks quota room first and empties the volume before copying so retries start clean.
   */
  const seedStep = Steps.define(SeedInput, {
    run: Effect.fn("VolumeProvisioner.seed")(function* (context, input) {
      const { volume, owner, allocation } = yield* load(input.volumeId);
      const done = allocation.preparation;
      if (done.seed === "done" || done.seed === "skipped") return;
      const engineVolume = done.engineVolume;
      if (done.handOver === true || engineVolume === undefined) {
        yield* record(context, allocation.id, { seed: "skipped" });
        return;
      }
      const image = yield* readDb.read(seedImageOf(context.operationId, input));
      if (Option.isNone(image)) {
        return yield* StepFailed.make({ reason: `${input.unitId} records no image to seed from` });
      }
      // A registry digest pinned without a pull (an explicit user skips `ImageUser`) may not be on
      // the node yet; a build's image ID is local only, so it is never pulled.
      const declared = yield* engine.inspectImage(image.value).pipe(
        Effect.catchTags({
          EngineNotFound: (missing) =>
            Str.includes("@sha256:")(image.value)
              ? Effect.flatMap(registries.authFor(volume.projectId, image.value), (auth) =>
                  engine.pullImage(image.value, auth),
                )
              : Effect.fail(missing),
        }),
      );
      if (!Hardening.declaresVolume(declared.volumes, input.path)) {
        if (done.seed === "started") return yield* leftBehind(input.path);
        yield* record(context, allocation.id, { seed: "skipped" });
        return;
      }
      yield* requireUnmounted(context, volume, engineVolume, allocation.directory);
      // Record `"started"` before copying so an interrupted seed re-runs rather than handing over partial files.
      if (done.seed === undefined) yield* record(context, allocation.id, { seed: "started" });
      const storage = yield* host
        .storageOf(allocation.directory)
        .pipe(Effect.option, Effect.map(Option.getOrUndefined));
      const room = emptyRoomOf(volume, storage?.blockBytes ?? DEFAULT_BLOCK_BYTES);
      const ran = yield* context
        .runWorker({
          kind: "seed",
          image: input.workerImage,
          entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
          command: AllocoWorker.commandOf("seed", {
            image: SEED_IMAGE,
            path: input.path,
            volume: "/v",
            optional: input.optional === true,
            room,
            owner: ownershipIn(volume, owner, offset).container,
          }),
          mounts: [
            { type: "volume", name: engineVolume, target: "/v" },
            { type: "image", source: image.value, target: SEED_IMAGE },
          ],
          limits: AllocoWorker.ARCHIVE_LIMITS,
          volume: volume.id,
        })
        .pipe(
          Effect.catchTags({
            WorkerFailed: (failed) => Effect.fail(seedFailure(input, room, failed)),
            WorkerDiskCapReached: (full) => Effect.fail(seedFailure(input, room, full)),
          }),
        );
      const said = AllocoWorker.resultOf(ran.logs);
      if (Option.isNone(said) || said.value.status !== "ok") {
        return yield* StepFailed.make({ reason: "the seed worker ended without saying it seeded" });
      }
      // An optional missing path skips emptying the volume, so refuse if an earlier abandoned seed left partial files.
      if (said.value.seeded === false && done.seed === "started") {
        return yield* leftBehind(input.path);
      }
      yield* record(context, allocation.id, {
        seed: said.value.seeded === false ? "skipped" : "done",
      });
      yield* host.invalidateDiskUsageCache(allocation.directory);
    }),
  });

  const handOver = Steps.define(VolumeInput, {
    run: Effect.fn("VolumeProvisioner.handOver")(function* (context, input) {
      const { volume, owner, allocation } = yield* load(input.volumeId);
      const engineVolume = allocation.preparation.engineVolume;
      if (allocation.preparation.handOver === true) return;
      if (engineVolume === undefined) {
        return yield* StepFailed.make({ reason: "the volume has no engine volume yet" });
      }
      if (allocation.preparation.seed === "started") {
        return yield* StepFailed.make({
          reason: "the volume's seed from the image never finished",
        });
      }
      yield* requireUnmounted(context, volume, engineVolume, allocation.directory);
      yield* context.runWorker({
        kind: "hand-over",
        image: input.workerImage,
        command: [
          "chown",
          "-R",
          "-h",
          `${owner.uid}:${ownershipIn(volume, owner, offset).container.gid}`,
          "/v",
        ],
        mounts: [{ type: "volume", name: engineVolume, target: "/v" }],
        volume: volume.id,
      });
      yield* record(context, allocation.id, { handOver: true });
    }),
  });

  const permissions = Steps.define(VolumeInput, {
    run: Effect.fn("VolumeProvisioner.permissions")(function* (context, input) {
      const { volume, owner, allocation } = yield* load(input.volumeId);
      const engineVolume = allocation.preparation.engineVolume;
      if (allocation.preparation.permissions !== undefined) return;
      const gid = volume.shareGroupGid;
      if (gid === null || engineVolume === undefined) {
        yield* record(context, allocation.id, { permissions: "skipped" });
        return;
      }
      yield* requireUnmounted(context, volume, engineVolume, allocation.directory);
      yield* context.runWorker({
        kind: "permissions",
        image: input.workerImage,
        command: ["sh", "-eu", "-c", permissionsScript(gid)],
        user: owner,
        groupAdd: [gid],
        mounts: [{ type: "volume", name: engineVolume, target: "/v" }],
        volume: volume.id,
      });
      yield* record(context, allocation.id, { permissions: "done" });
    }),
  });

  return VolumeProvisioner.of({
    steps: {
      [PREPARATION_STEPS.allocate]: allocate,
      [PREPARATION_STEPS.seed]: seedStep,
      [PREPARATION_STEPS.handOver]: handOver,
      [PREPARATION_STEPS.permissions]: permissions,
    },
  });
});

export const layer = (options?: Options) => Layer.effect(VolumeProvisioner, make(options));
