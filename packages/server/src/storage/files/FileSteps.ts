/**
 * Operation steps for contained Files workers (renames, removals, archives).
 *
 * Workers run offline as the volume's owner under the volume write gate, beside running servers
 * via pinned `O_PATH` descriptors so concurrent swaps cannot redirect them. Refusals, quota caps,
 * and deadlines fail the operation with the problem the caller acts on (`FileWorkerVerdicts.ts`) instead of
 * pausing it for operator intervention.
 */
import { Ids, OperationSteps, Runtime } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { archiveDeadlineMs } from "@alloco/runtime/worker/WorkerSpecs.ts";
import { EXTRACT_PREFIX, UNRESTORED_PREFIX } from "@alloco/worker/Leftovers.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { ReadDb } from "#store/ReadDb.ts";

import * as QuietVolume from "../QuietVolume.ts";
import { DEFAULT_BLOCK_BYTES, writersOf } from "../VolumeRows.ts";
import { Volumes } from "../Volumes.ts";
import { VolumeWrites } from "../VolumeWrites.ts";
import { FileCompressions } from "./FileCompressions.ts";
import { type FilesRefusal, problemOf } from "./FileProblems.ts";
import * as Uploads from "./FileUploads.ts";
import {
  ArchiveOutcome,
  archiveRefusal,
  HelperResult,
  helperRefusal,
} from "./FileWorkerVerdicts.ts";
import * as Managed from "./ManagedFileRules.ts";
import { replacedFileAt } from "./PathAccess.ts";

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

const HelperJob = Schema.Union([
  Schema.Struct({ job: Schema.Literal("rename"), from: Schema.String, to: Schema.String }),
  Schema.Struct({ job: Schema.Literal("remove"), path: Schema.String }),
]);

/** The job's paths as the unit's container names them, for its refusals. */
const HelperShown = Schema.Struct({
  path: Schema.String,
  target: Schema.String,
  mount: Schema.String,
});

export const HelperInput = Schema.Struct({ ...Owner, helper: HelperJob, shown: HelperShown });
export type HelperInput = typeof HelperInput.Type;

const ArchiveJob = Schema.Union([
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
]);
export type ArchiveJob = typeof ArchiveJob.Type;

const ArchiveShown = Schema.Struct({
  refusedPath: Schema.String,
  archivePath: Schema.String,
  landsIn: Schema.String,
});

export const ArchiveInput = Schema.Struct({ ...Owner, archive: ArchiveJob, shown: ArchiveShown });
export type ArchiveInput = typeof ArchiveInput.Type;

export const specs = {
  upload: Uploads.upload,
  helper: StepDefinitions.spec(OperationSteps.FILES.helper, HelperInput, HelperResult),
  archive: StepDefinitions.spec(OperationSteps.FILES.archive, ArchiveInput, ArchiveOutcome),
};

interface Usage {
  readonly bytesUsed: number;
  readonly inodesUsed: number;
  readonly capBytes: number;
  readonly source: "quota" | "walk";
}

/** Computes remaining byte and inode room for an archive job, crediting `replaced` bytes. */
export const roomOf = (usage: Usage, replaced: number, blockBytes: number) => ({
  bytes: Math.max(0, usage.capBytes - (usage.bytesUsed - replaced)),
  inodes: Math.max(0, inodeCapOf(usage.capBytes) - usage.inodesUsed),
  blockBytes,
});
type Room = ReturnType<typeof roomOf>;

const hasFootprint = (
  footprint: AllocoWorker.Footprint | undefined,
): footprint is AllocoWorker.Footprint =>
  footprint !== undefined && (footprint.inodes > 0 || footprint.bytes > 0);

const sanitizeWorkerOutput = (output: string): string => {
  const lines = Arr.filter(
    Str.split(AllocoWorker.withoutProgress(output), "\n"),
    (line) => !Str.startsWith(AllocoWorker.RESULT_PREFIX)(Str.trim(line)),
  );
  const cleaned = Str.trim(Arr.join(lines, "\n"));
  return cleaned === "" ? "archive worker failed" : cleaned;
};

const isInodesOver = (footprint: AllocoWorker.Footprint | undefined, room: Room): boolean => {
  if (!hasFootprint(footprint)) return room.inodes === 0 && room.bytes > 0;
  if (footprint.inodes > room.inodes) return footprint.bytes <= room.bytes;
  return footprint.inodes > 0 && footprint.inodes === room.inodes && footprint.bytes < room.bytes;
};

const diskFullOutcome = (
  footprint: AllocoWorker.Footprint | undefined,
  usage: Usage,
  room: Room,
): ArchiveOutcome => {
  const known = hasFootprint(footprint) ? footprint : undefined;
  if (isInodesOver(footprint, room)) {
    return {
      outcome: "over_limit",
      resource: "inodes",
      bytesUsed: usage.bytesUsed,
      incomingBytes: known?.bytes ?? 0,
      capBytes: usage.capBytes,
      inodesUsed: usage.inodesUsed,
      incomingInodes: Math.max(known?.inodes ?? 0, room.inodes + 1),
      inodesCap: inodeCapOf(usage.capBytes),
    };
  }
  return {
    outcome: "over_limit",
    bytesUsed: usage.bytesUsed,
    incomingBytes: Math.max(known?.bytes ?? 0, room.bytes + 1),
    capBytes: usage.capBytes,
  };
};

export const archiveOutcomeOf = (
  exited: HelperResult,
  usage: Usage,
  room: Room,
): ArchiveOutcome => {
  const said = AllocoWorker.resultOf(exited.output);
  if (Option.isNone(said)) {
    return {
      outcome: "failed",
      exitCode: exited.exitCode,
      output: sanitizeWorkerOutput(exited.output),
    };
  }
  const result = said.value;
  if (result.status === "ok" && exited.exitCode === 0) return { outcome: "ok" };
  if (result.status === "disk_full") return diskFullOutcome(result.footprint, usage, room);
  if (result.status === "refused" && result.exists === true) {
    return { outcome: "exists", entries: result.entries ?? 1 };
  }
  return result.status === "refused"
    ? { outcome: "refused", detail: result.detail ?? "refused" }
    : {
        outcome: "failed",
        exitCode: exited.exitCode,
        output:
          (result.status === "failed" ? result.detail : undefined) ??
          sanitizeWorkerOutput(exited.output),
      };
};

/** Standard `timeout(1)` exit status when a worker exceeds its deadline. */
const TIMED_OUT_EXIT = 124;

/**
 * What became of a compression, by its worker's own word: an `ok` or `stopped` it said stands
 * however its container ended, as it says either only once that is so. Without a word the archive
 * may be there or not.
 */
export const compressionOutcomeOf = (
  exited: HelperResult,
  usage: Usage,
  room: Room,
): ArchiveOutcome => {
  const { exitCode, output } = exited;
  const said = Option.getOrUndefined(AllocoWorker.resultOf(output));
  if (said === undefined) return { outcome: "unconfirmed", output: sanitizeWorkerOutput(output) };
  if (said.status === "ok") return { outcome: "ok" };
  if (said.status !== "stopped") return archiveOutcomeOf(exited, usage, room);
  // Its deadline stops a worker with the same signal a person does.
  return exitCode === TIMED_OUT_EXIT
    ? {
        outcome: "failed",
        exitCode,
        output: `${sanitizeWorkerOutput(output)}. Nothing was created.`,
      }
    : { outcome: "stopped" };
};

type Contained = Omit<HelperInput, "helper" | "shown"> & {
  readonly command: ReadonlyArray<string>;
  readonly limits?: typeof AllocoWorker.ARCHIVE_LIMITS;
  readonly deadlineMs?: number;
  /** Whether what the worker said while its deadline stopped it still counts. */
  readonly heardLate?: boolean;
};

/** The longest argument the kernel hands a process: 128 KiB, its closing NUL among them. */
const MAX_ARGUMENT_BYTES = 128 * 1024 - 1;

const runContained = (context: StepDefinitions.StepContext, spec: Contained) =>
  context
    .runWorker({
      kind: "file-helper",
      image: spec.image,
      entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
      command: spec.command,
      user: { uid: spec.uid, gid: spec.gid },
      groupAdd: spec.groupAdd.length === 0 ? undefined : spec.groupAdd,
      mounts: [{ type: "volume", name: spec.engineVolume, target: "/v", readOnly: false }],
      limits: spec.limits,
      deadlineMs: spec.deadlineMs,
      volume: spec.volumeId,
    })
    .pipe(
      Effect.map((exited): HelperResult => ({ exitCode: exited.exitCode, output: exited.logs })),
      Effect.catchTags({
        WorkerFailed: (failed) =>
          Effect.succeed({ exitCode: failed.exitCode, output: failed.logs }),
        WorkerDiskCapReached: (full) =>
          Effect.succeed({ exitCode: full.exitCode, output: full.logs }),
        // Return timeout directly to the caller so the step releases the volume lock immediately.
        WorkerTimedOut: (late) =>
          Effect.succeed({
            exitCode: TIMED_OUT_EXIT,
            output: `the job did not finish within its ${Math.round(late.durationMs / 1000)} s deadline${spec.heardLate === true ? `\n${late.logs}` : ""}`,
          }),
      }),
    );

/** What an extraction whose worker was killed leaves, for the person who reads why it failed. */
const interruptedExtract = (operationId: Ids.OperationId, replaces: boolean) =>
  replaces
    ? `The archive may be only partly unpacked. The next file change on the volume can make a folder whose name starts with ${UNRESTORED_PREFIX}${operationId} appear at the top of the volume. It can hold originals that were replaced and new files that were not moved yet. Move back what you need, then extract the archive again. If no such folder appears, either nothing or everything was replaced.`
    : "The archive may be only partly unpacked. No existing file was replaced. Extract the archive again, with replace on.";

const workerJobOf = (
  input: ArchiveInput,
  staging: string,
  room: Room,
  managed: ReadonlyArray<string>,
) =>
  input.archive.job === "extract"
    ? AllocoWorker.commandOf("extract", {
        volume: "/v",
        archive: input.archive.archive,
        into: input.archive.into,
        staging,
        room,
        shared: input.archive.shared,
        exclude: managed,
        replace: input.archive.replace,
      })
    : AllocoWorker.commandOf("compress", {
        volume: "/v",
        sources: input.archive.sources,
        archive: input.archive.archive,
        format: input.archive.format,
        maxBytes: room.bytes,
        exclude: managed,
        replace: input.archive.replace,
      });

const helperJobOf = (helper: HelperInput["helper"], managed: ReadonlyArray<string>) =>
  helper.job === "rename"
    ? AllocoWorker.commandOf("rename", {
        volume: "/v",
        from: helper.from,
        to: helper.to,
        exclude: managed,
      })
    : AllocoWorker.commandOf("remove", { volume: "/v", path: helper.path, exclude: managed });

/** Ends the operation `failed` with the problem a client acts on (replace, chmod, free space). */
const refuse = (refusal: FilesRefusal | undefined) =>
  refusal === undefined
    ? Effect.void
    : Effect.fail(StepRefused.make({ reason: refusal.message, problem: problemOf(refusal) }));

const targetOf = (input: HelperInput | ArchiveInput) => ({
  volumeId: input.volumeId,
  engineVolume: input.engineVolume,
  directory: input.directory,
});

export const steps = Effect.gen(function* () {
  const writes = yield* VolumeWrites;
  const volumes = yield* Volumes;
  const compressions = yield* FileCompressions;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const engine = yield* Engine;

  /**
   * Runs `work` beside the volume's own servers after verifying no external writer mounts the
   * volume, and rechecks afterward to detect any external mount that started mid-job.
   */
  const beside = Effect.fn("Files.beside")(function* <A, E, R>(
    context: StepDefinitions.StepContext,
    target: QuietVolume.Target,
    work: Effect.Effect<A, E, R>,
  ) {
    const writers = yield* readDb.read(writersOf(target.volumeId));
    const policy: QuietVolume.Policy = {
      operationId: context.operationId,
      stepIdx: context.stepIdx,
      allowed: new Set(Arr.map(writers, (writer) => writer.unitId)),
    };
    const check = readDb.read(AppliedContainers.all).pipe(
      Effect.flatMap((recorded) => QuietVolume.liveMounters(engine, [target], recorded, policy)),
      Effect.flatMap((mounters) =>
        QuietVolume.refuseBlockers(QuietVolume.judge(mounters, policy).blockers),
      ),
    );
    // Return pre-touch refusals directly so the step releases all locks immediately.
    yield* check.pipe(
      Effect.catchTags({
        VolumeNotQuiet: (blocked) => Effect.fail(StepRefused.make({ reason: blocked.message })),
      }),
    );
    return yield* Effect.tap(work, () => check);
  });

  /** Read under the job's locks so no unit start can render a new managed file concurrently. */
  const managedPaths = (volume: Ids.VolumeId) =>
    Effect.map(
      readDb.read(Managed.managedIn(volume)),
      Arr.map((path) => path.relPath),
    );

  const archive = Effect.fn("Files.archive")(function* (
    context: StepDefinitions.StepContext,
    input: ArchiveInput,
  ) {
    return yield* beside(
      context,
      targetOf(input),
      Effect.gen(function* () {
        yield* host.invalidateDiskUsageCache(input.directory);
        const replaced = yield* (
          input.archive.job === "compress"
            ? replacedFileAt(host, input.directory, input.archive.archive)
            : Effect.succeed({ bytes: 0, inodes: 0 })
        ).pipe(Effect.asSome, Effect.catchTags({ SymlinkRefused: () => Effect.succeedNone }));
        if (Option.isNone(replaced)) return { outcome: "symlinked" } as const;
        const usage = yield* volumes.measureUsage(input.volumeId);
        if (usage.unmeasured !== undefined) {
          return {
            outcome: "over_limit",
            bytesUsed: usage.bytesUsed,
            incomingBytes: 0,
            capBytes: usage.capBytes,
            unmeasured: usage.unmeasured,
          } as const;
        }
        const storage = yield* Effect.option(host.storageOf(input.directory));
        const blockBytes = Option.match(storage, {
          onNone: () => DEFAULT_BLOCK_BYTES,
          onSome: (s) => s.blockBytes,
        });
        const room = roomOf(usage, replaced.value.bytes, blockBytes);
        if (
          input.archive.job === "compress" &&
          replaced.value.inodes === 0 &&
          room.inodes < 1 &&
          room.bytes > 0
        ) {
          return {
            outcome: "over_limit",
            resource: "inodes",
            bytesUsed: usage.bytesUsed,
            incomingBytes: 0,
            capBytes: usage.capBytes,
            inodesUsed: usage.inodesUsed,
            incomingInodes: 1,
            inodesCap: inodeCapOf(usage.capBytes),
          } as const;
        }
        const handles =
          input.archive.job === "compress"
            ? usage.bytesUsed
            : (yield* replacedFileAt(host, input.directory, input.archive.archive).pipe(
                Effect.catchTags({ SymlinkRefused: () => Effect.succeed({ bytes: 0 }) }),
              )).bytes;
        const managed = yield* managedPaths(input.volumeId);
        const staging = `${EXTRACT_PREFIX}${context.operationId}`;
        const command = workerJobOf(input, staging, room, managed);
        if (Arr.some(command, (part) => Buffer.byteLength(part) > MAX_ARGUMENT_BYTES)) {
          return {
            outcome: "refused",
            detail: "the job names too many items and managed files to start",
          } as const;
        }
        const interrupted =
          input.archive.job === "extract"
            ? ` ${interruptedExtract(context.operationId, input.archive.replace)}`
            : "";
        const exited = yield* runContained(context, {
          ...input,
          command,
          limits: AllocoWorker.ARCHIVE_LIMITS,
          deadlineMs: archiveDeadlineMs(handles),
          heardLate: input.archive.job === "compress",
        }).pipe(
          Effect.catchTags({
            WorkerVanished: (gone) =>
              Effect.fail(StepFailed.make({ reason: `${gone.message}.${interrupted}` })),
          }),
        );
        const outcomeOf =
          input.archive.job === "compress" ? compressionOutcomeOf : archiveOutcomeOf;
        const said = Option.getOrUndefined(AllocoWorker.resultOf(exited.output));
        if (said === undefined && input.archive.job === "extract") {
          return {
            outcome: "failed",
            exitCode: exited.exitCode,
            output: `${sanitizeWorkerOutput(exited.output)}.${interrupted}`,
          } as const;
        }
        if (said?.status === "disk_full" && !hasFootprint(said.footprint)) {
          yield* host.invalidateDiskUsageCache(input.directory);
          const current = yield* volumes.measureUsage(input.volumeId);
          return outcomeOf(exited, current, roomOf(current, replaced.value.bytes, blockBytes));
        }
        return outcomeOf(exited, usage, room);
      }),
    );
  });

  const uploads = yield* Uploads.steps;
  const handlers = {
    ...uploads,
    [HELPER_STEP]: StepDefinitions.define(specs.helper, {
      run: Effect.fn("Files.helper")(function* (context, input, checkpoint) {
        const done = yield* checkpoint.read;
        const result = Option.isSome(done)
          ? done.value
          : yield* writes.exclusive(
              input.volumeId,
              beside(
                context,
                targetOf(input),
                Effect.flatMap(managedPaths(input.volumeId), (managed) =>
                  runContained(context, {
                    ...input,
                    command: helperJobOf(input.helper, managed),
                  }),
                ),
              ),
            );
        if (Option.isNone(done)) yield* checkpoint.write(result);
        yield* host.invalidateDiskUsageCache(input.directory);
        yield* refuse(helperRefusal(result, input.shown));
      }),
    }),
    [ARCHIVE_STEP]: StepDefinitions.define(specs.archive, {
      run: Effect.fn("Files.archiveStep")(function* (context, input, checkpoint) {
        const done = yield* checkpoint.read;
        const work = writes.exclusive(input.volumeId, archive(context, input));
        const outcome = Option.isSome(done)
          ? done.value
          : // An extraction stopped halfway would leave its folder half merged.
            yield* input.archive.job === "compress" ? compressions.during(context, work) : work;
        if (Option.isNone(done)) yield* checkpoint.write(outcome);
        yield* host.invalidateDiskUsageCache(input.directory);
        yield* refuse(archiveRefusal(input.volumeId, outcome, input.shown));
      }),
    }),
  };
  return handlers;
});
