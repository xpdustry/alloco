/**
 * Renames, removals and archives, each in an offline worker that runs as the volume's owner and
 * mounts only that volume. A server may keep running beside it: the worker follows no symlink.
 */
import { Ids, OperationSteps, Runtime } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { ARCHIVE_LIMITS, archiveDeadlineMs } from "@alloco/runtime/worker/WorkerSpecs.ts";
import { EXTRACT_PREFIX } from "@alloco/worker/Leftovers.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { managedPathsIn } from "../ManagedFilePlacement.ts";
import * as QuietVolume from "../QuietVolume.ts";
import { FilesExist, FilesHelperFailed, FilesNotFound } from "../StorageErrors.ts";
import { DEFAULT_BLOCK_BYTES, fetchVolume, writersOf } from "../VolumeRows.ts";
import { Volumes } from "../Volumes.ts";
import { VolumeWrites } from "../VolumeWrites.ts";
import { FileCompressions } from "./FileCompressions.ts";
import { FilesRefusal, refuseStep } from "./FileProblems.ts";
import * as Uploads from "./FileUploads.ts";
import * as PathAccess from "./PathAccess.ts";

export const HELPER_STEP = OperationSteps.FILES.helper;
export const ARCHIVE_STEP = OperationSteps.FILES.archive;

const Owner = {
  volumeId: Ids.VolumeId,
  engineVolume: Schema.String,
  directory: Schema.String,
  image: Schema.String,
  uid: Runtime.ContainerUid,
  gid: Runtime.ContainerGid,
  groupAdd: Schema.Array(Schema.Int),
};

const HelperInput = Schema.Struct({
  ...Owner,
  helper: Schema.Union([
    Schema.Struct({ job: Schema.Literal("rename"), from: Schema.String, to: Schema.String }),
    Schema.Struct({ job: Schema.Literal("remove"), path: Schema.String }),
  ]),
  /** The same paths as the server names them. */
  shown: Schema.Struct({ path: Schema.String, target: Schema.String, mount: Schema.String }),
});
export type HelperInput = typeof HelperInput.Type;

const ArchiveInput = Schema.Struct({
  ...Owner,
  archive: Schema.Union([
    Schema.Struct({
      job: Schema.Literal("extract"),
      archive: Schema.String,
      into: Schema.String,
      shared: Schema.Boolean,
      replace: Schema.Boolean,
    }),
    Schema.Struct({
      job: Schema.Literal("compress"),
      sources: Schema.Array(Schema.String),
      archive: Schema.String,
      format: Schema.Literals(["tar.gz", "tar.xz", "tar.zst", "zip", "tar"]),
      replace: Schema.Boolean,
    }),
  ]),
  shown: Schema.Struct({
    refusedPath: Schema.String,
    archivePath: Schema.String,
    landsIn: Schema.String,
  }),
});
export type ArchiveInput = typeof ArchiveInput.Type;

/** Saved once the worker ended, so that a node that restarts then does not run it again. */
export const Outcome = Schema.Struct({ refusal: Schema.NullOr(FilesRefusal) });

export const specs = {
  upload: Uploads.spec,
  helper: StepDefinitions.spec(OperationSteps.FILES.helper, HelperInput, Outcome),
  archive: StepDefinitions.spec(OperationSteps.FILES.archive, ArchiveInput, Outcome),
};

/** The exit code of `timeout(1)`. */
const TIMED_OUT = 124;

/** The kernel takes no longer argument, its closing NUL included. */
const MAX_ARGUMENT_BYTES = 128 * 1024 - 1;

interface Exited {
  readonly exitCode: number;
  readonly output: string;
}

const saidOf = ({ output }: Exited) => AllocoWorker.resultOf(output);

/** What a worker printed for people. */
const printedOf = ({ exitCode, output }: Exited) =>
  AllocoWorker.withoutProgress(output)
    .split("\n")
    .filter((line) => !line.trim().startsWith(AllocoWorker.RESULT_PREFIX))
    .join("\n")
    .trim() || `exit ${exitCode}`;

const helperRefusal = (exited: Exited, { mount, path, target }: HelperInput["shown"]) => {
  const said = saidOf(exited);
  if (said?.status === "ok") return null;
  if (said?.status === "refused") {
    if (said.exists === true) {
      return Conflict.make({ code: "already_exists", detail: `${target} already exists.` });
    }
    if (said.missing === true) return FilesNotFound.make({ path });
    return PathAccess.refused(path, said.detail ?? "refused");
  }
  const detail = said !== undefined && "detail" in said ? said.detail : undefined;
  return FilesHelperFailed.make({
    exitCode: exited.exitCode,
    // The worker has the volume at `/v`.
    detail: (detail ?? printedOf(exited)).replaceAll(
      /(?<before>^|[\s'"`(])\/v(?=[/\s'"`):]|$)/gmu,
      (_, before: string) => `${before}${mount}`,
    ),
  });
};

const archiveRefusal = (exited: Exited, { archive, shown }: ArchiveInput) => {
  const { exitCode } = exited;
  const said = saidOf(exited);
  if (said?.status === "ok") return null;
  if (said?.status === "refused") {
    return said.exists === true
      ? FilesExist.make({ path: shown.landsIn, entries: said.entries ?? 1 })
      : PathAccess.refused(shown.refusedPath, said.detail ?? "refused");
  }
  const printed = printedOf(exited);
  if (said?.status === "stopped") {
    return exitCode === TIMED_OUT
      ? FilesHelperFailed.make({ exitCode, detail: `${printed}. Nothing was created.` })
      : Conflict.make({
          code: "compression_stopped",
          detail: "Stopped. Nothing was created.",
        });
  }
  if (said === undefined && archive.job === "compress") {
    return Conflict.make({
      code: "compression_unconfirmed",
      detail: `Could not confirm whether ${shown.archivePath} was created. Check the folder before trying again. ${printed}`,
    });
  }
  const detail =
    said === undefined ? `${printed}. ${interrupted(archive)}` : (said.detail ?? printed);
  return FilesHelperFailed.make({ exitCode, detail });
};

/** What a killed extraction leaves. */
const interrupted = ({ replace }: ArchiveInput["archive"]) =>
  `The archive may be only partly unpacked. ${replace ? "Files it replaced may be gone" : "No existing file was replaced"}. Extract the archive again, with replace on.`;

export const steps = Effect.gen(function* () {
  const access = yield* PathAccess.make;
  const compressions = yield* FileCompressions;
  const engine = yield* Engine;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const volumes = yield* Volumes;
  const writes = yield* VolumeWrites;

  /** Runs `work` unless a container that is not alloco's writes to the volume, before or after. */
  const beside = Effect.fn("Files.beside")(function* <A, E, R>(
    { operationId, stepIdx }: StepDefinitions.StepContext,
    input: HelperInput | ArchiveInput,
    work: Effect.Effect<A, E, R>,
  ) {
    const writers = yield* readDb.read(writersOf(input.volumeId));
    const allowed = new Set(Arr.map(writers, ({ unitId }) => unitId));
    const policy: QuietVolume.Policy = { operationId, stepIdx, allowed };
    const check = Effect.gen(function* () {
      const recorded = yield* readDb.read(AppliedContainers.all);
      const mounters = yield* QuietVolume.liveMounters(engine, [input], recorded, policy);
      yield* QuietVolume.refuseBlockers(QuietVolume.judge(mounters, policy).blockers);
    });
    yield* check.pipe(
      Effect.catchTags({
        VolumeNotQuiet: ({ message }) => Effect.fail(StepRefused.make({ reason: message })),
      }),
    );
    return yield* Effect.tap(work, check);
  });

  const runContained = (
    context: StepDefinitions.StepContext,
    { engineVolume, gid, groupAdd, image, uid, volumeId }: HelperInput | ArchiveInput,
    job: ReturnType<typeof AllocoWorker.job>,
    options: Pick<StepDefinitions.StepWorkerRequest, "limits" | "deadlineMs"> = {},
  ) =>
    context
      .runWorker({
        kind: "file-helper",
        image,
        ...job,
        ...options,
        user: { uid, gid },
        groupAdd: groupAdd.length === 0 ? undefined : groupAdd,
        mounts: [{ type: "volume", name: engineVolume, target: "/v", readOnly: false }],
        volume: volumeId,
      })
      .pipe(
        Effect.catchTags({
          WorkerFailed: (failed) => Effect.succeed(failed),
          WorkerTimedOut: ({ durationMs, logs }) =>
            Effect.succeed({
              exitCode: TIMED_OUT,
              logs: `the job did not finish within its ${Math.round(durationMs / 1000)} s deadline\n${logs}`,
            }),
        }),
        Effect.map(({ exitCode, logs }): Exited => ({ exitCode, output: logs })),
      );

  const help = Effect.fn("Files.help")(function* (
    context: StepDefinitions.StepContext,
    input: HelperInput,
  ) {
    const { helper, shown, volumeId } = input;
    const exclude = yield* readDb.read(managedPathsIn(volumeId));
    const { job: _, ...paths } = helper;
    const place = { volume: "/v", exclude };
    const exited = yield* runContained(
      context,
      input,
      "from" in paths
        ? AllocoWorker.job("rename", { ...place, ...paths })
        : AllocoWorker.job("remove", { ...place, ...paths }),
    );
    return helperRefusal(exited, shown);
  });

  const roomOf = Effect.fn("Files.roomOf")(function* (
    { directory, volumeId }: ArchiveInput,
    replacedBytes: number,
    held: PathAccess.Room,
  ) {
    yield* host.invalidateDiskUsageCache(directory);
    const usage = yield* volumes.measureUsage(volumeId);
    const blockBytes = yield* host.storageOf(directory).pipe(
      Effect.map((storage) => storage.blockBytes),
      Effect.orElseSucceed(() => DEFAULT_BLOCK_BYTES),
    );
    return {
      usage,
      room: {
        bytes: Math.max(0, usage.capBytes - (usage.bytesUsed - replacedBytes) - held.bytes),
        inodes: Math.max(0, inodeCapOf(usage.capBytes) - usage.inodesUsed - held.inodes),
        blockBytes,
      },
    };
  });

  const archive = Effect.fn("Files.archive")(function* (
    context: StepDefinitions.StepContext,
    input: ArchiveInput,
  ) {
    const { archive: job, directory, shown, volumeId } = input;
    const volume = yield* readDb.read(fetchVolume(volumeId));
    const packed = yield* access.replacedOf({ directory, relPath: job.archive });
    const replaced = job.job === "compress" ? packed : { bytes: 0, inodes: 0 };
    const archiveBytes = job.job === "compress" ? Infinity : packed.bytes;
    const at = { directory, relPath: job.archive };
    const held = yield* access.heldIn(volumeId, at, archiveBytes);
    const { room, usage } = yield* roomOf(input, replaced.bytes, held);
    yield* access.checkRoom(volume, 1, replaced.bytes, 1 - replaced.inodes, held);
    // Read under the job's locks, so no server renders another file meanwhile.
    const exclude = yield* readDb.read(managedPathsIn(volumeId));
    const work =
      job.job === "extract"
        ? AllocoWorker.job("extract", {
            volume: "/v",
            archive: job.archive,
            into: job.into,
            staging: `${EXTRACT_PREFIX}${context.operationId}`,
            room,
            shared: job.shared,
            exclude,
            replace: job.replace,
          })
        : AllocoWorker.job("compress", {
            volume: "/v",
            sources: job.sources,
            archive: job.archive,
            format: job.format,
            maxBytes: room.bytes,
            exclude,
            replace: job.replace,
          });
    if (work.command.some((argument) => Buffer.byteLength(argument) > MAX_ARGUMENT_BYTES)) {
      return PathAccess.refused(
        shown.refusedPath,
        "the job names too many items and managed files to start",
      );
    }
    const exited = yield* runContained(context, input, work, {
      limits: ARCHIVE_LIMITS,
      deadlineMs: archiveDeadlineMs(job.job === "compress" ? usage.bytesUsed : packed.bytes),
    }).pipe(
      Effect.catchTags({
        WorkerVanished: ({ message }) =>
          StepFailed.make({
            reason: job.job === "extract" ? `${message}. ${interrupted(job)}` : `${message}.`,
          }),
      }),
    );
    const said = saidOf(exited);
    if (said?.status !== "disk_full") return archiveRefusal(exited, input);
    const { bytes, inodes } = said.footprint ?? { bytes: 0, inodes: 0 };
    // Without a footprint the kernel's quota refused a write, so what is there now says which.
    const now = bytes + inodes > 0 ? { room, usage } : yield* roomOf(input, replaced.bytes, held);
    const isOutOfInodes =
      bytes + inodes > 0
        ? inodes > room.inodes && bytes <= room.bytes
        : now.room.inodes === 0 && now.room.bytes > 0;
    return isOutOfInodes
      ? PathAccess.overLimit(now.usage, bytes, Math.max(inodes, now.room.inodes + 1), held)
      : PathAccess.overLimit(now.usage, Math.max(bytes, now.room.bytes + 1), 0, held);
  });

  /** Runs a job once, saves how it ended, and fails its operation if it was refused. */
  const finish = Effect.fn("Files.finishJob")(function* <E, R>(
    context: StepDefinitions.StepContext,
    input: HelperInput | ArchiveInput,
    checkpoint: StepDefinitions.Checkpoint<typeof Outcome.Type>,
    job: Effect.Effect<FilesRefusal | null, E, R>,
  ) {
    const saved = yield* checkpoint.read;
    const refusal = Option.isSome(saved)
      ? saved.value.refusal
      : yield* writes.exclusive(input.volumeId, beside(context, input, job));
    if (Option.isNone(saved)) yield* checkpoint.write({ refusal });
    yield* host.invalidateDiskUsageCache(input.directory);
    if (refusal !== null) return yield* refuseStep(refusal);
  });

  const uploads = yield* Uploads.steps;
  return {
    ...uploads,
    [HELPER_STEP]: StepDefinitions.define(specs.helper, {
      run: Effect.fn("Files.helperStep")(function* (context, input, checkpoint) {
        yield* finish(context, input, checkpoint, help(context, input));
      }),
    }),
    [ARCHIVE_STEP]: StepDefinitions.define(specs.archive, {
      run: Effect.fn("Files.archiveStep")(function* (context, input, checkpoint) {
        const work = archive(context, input).pipe(
          PathAccess.inPlace(input.shown.archivePath),
          Effect.catchTags({
            FilesOverDiskLimit: (over) => Effect.succeed(over),
            FilesPathRefused: (bad) => Effect.succeed(bad),
          }),
        );
        const job = finish(context, input, checkpoint, work);
        // An extraction that stopped halfway would leave its folder half merged.
        yield* input.archive.job === "compress" ? compressions.during(context, job) : job;
      }),
    }),
  };
});
