/**
 * Operation steps for contained Files workers (renames, removals, archives).
 *
 * Workers run offline as the volume's owner under the volume write gate, beside running servers
 * via pinned `O_PATH` descriptors so concurrent swaps cannot redirect them. Refusals, quota caps,
 * and deadlines return directly to the caller instead of pausing the operation for operator intervention.
 */
import { Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { Engine } from "#engine/Engine.ts";
import { Host } from "#host/Host.ts";
import { inodeCapOf } from "#host/ProjectQuota.ts";
import { StepRefused } from "#ops/Errors.ts";
import * as Steps from "#ops/Steps.ts";
import { KeyRing } from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";
import { archiveDeadlineMs } from "#worker/Specs.ts";

import { OverLimit } from "../Errors.ts";
import * as QuietVolume from "../QuietVolume.ts";
import { DEFAULT_BLOCK_BYTES, writersOf } from "../VolumeRows.ts";
import { Volumes } from "../Volumes.ts";
import { VolumeWrites } from "../VolumeWrites.ts";
import * as Managed from "./Managed.ts";
import { replacedFileAt } from "./PathAccess.ts";

export const HELPER_STEP = "storage.files.helper";
export const ARCHIVE_STEP = "storage.files.archive";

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

const HelperInput = Schema.Struct({ ...Owner, helper: HelperJob });
export type HelperInput = typeof HelperInput.Type;

export const HelperResult = Schema.Struct({ exitCode: Schema.Int, output: Schema.String });
export type HelperResult = typeof HelperResult.Type;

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
    source: Schema.String,
    archive: Schema.String,
    format: Schema.Literals(["tar.gz", "tar.xz", "tar.zst", "zip", "tar"]),
    replace: Schema.Boolean,
  }),
]);
export type ArchiveJob = typeof ArchiveJob.Type;

const ArchiveInput = Schema.Struct({ ...Owner, archive: ArchiveJob });
export type ArchiveInput = typeof ArchiveInput.Type;

export const ArchiveOutcome = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("ok") }),
  Schema.Struct({ outcome: Schema.Literal("over_limit"), ...OverLimit }),
  Schema.Struct({ outcome: Schema.Literal("refused"), detail: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("exists"), entries: Schema.Int }),
  Schema.Struct({ outcome: Schema.Literal("symlinked") }),
  Schema.Struct({ outcome: Schema.Literal("failed"), exitCode: Schema.Int, output: Schema.String }),
]);
export type ArchiveOutcome = typeof ArchiveOutcome.Type;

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
  footprint: AllocoWorker.Result["footprint"],
): footprint is NonNullable<AllocoWorker.Result["footprint"]> =>
  footprint !== undefined && (footprint.inodes > 0 || footprint.bytes > 0);

const sanitizeWorkerOutput = (output: string): string => {
  const lines = Arr.filter(
    Str.split(output, "\n"),
    (line) => !Str.startsWith(AllocoWorker.RESULT_PREFIX)(Str.trim(line)),
  );
  const cleaned = Str.trim(Arr.join(lines, "\n"));
  return cleaned === "" ? "archive worker failed" : cleaned;
};

const isInodesOver = (footprint: AllocoWorker.Result["footprint"], room: Room): boolean => {
  if (!hasFootprint(footprint)) return room.inodes === 0 && room.bytes > 0;
  if (footprint.inodes > room.inodes) return footprint.bytes <= room.bytes;
  return footprint.inodes > 0 && footprint.inodes === room.inodes && footprint.bytes < room.bytes;
};

const diskFullOutcome = (
  footprint: AllocoWorker.Result["footprint"],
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
        output: result.detail ?? sanitizeWorkerOutput(exited.output),
      };
};

type Contained = Omit<HelperInput, "helper"> & {
  readonly command: ReadonlyArray<string>;
  /** Hex-encoded HMAC key for merge journals; see `AllocoWorker.JOURNAL_KEY_ENV`. */
  readonly key: string;
  readonly limits?: typeof AllocoWorker.ARCHIVE_LIMITS;
  readonly deadlineMs?: number;
};

/** Standard `timeout(1)` exit status when a worker exceeds its deadline. */
const TIMED_OUT_EXIT = 124;

const runContained = (context: Steps.StepContext, spec: Contained) =>
  context
    .runWorker({
      kind: "file-helper",
      image: spec.image,
      entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
      command: spec.command,
      env: {
        [AllocoWorker.JOURNAL_KEY_ENV]: { secret: Redacted.make(spec.key), version: "1" },
      },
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
            output: `the job did not finish within its ${Math.round(late.durationMs / 1000)} s deadline`,
          }),
      }),
    );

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
        source: input.archive.source,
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

const JOURNAL_KEY_DOMAIN = "merge-journal";

const targetOf = (input: HelperInput | ArchiveInput) => ({
  volumeId: input.volumeId,
  engineVolume: input.engineVolume,
  directory: input.directory,
});

export const steps = Effect.gen(function* () {
  const writes = yield* VolumeWrites;
  const volumes = yield* Volumes;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const keyRing = yield* KeyRing;
  const engine = yield* Engine;

  /**
   * Runs `work` beside the volume's own servers after verifying no external writer mounts the
   * volume, and rechecks afterward to detect any external mount that started mid-job.
   */
  const beside = Effect.fn("Files.beside")(function* <A, E, R>(
    context: Steps.StepContext,
    target: QuietVolume.Target,
    work: Effect.Effect<A, E, R>,
  ) {
    const writers = yield* readDb.read(writersOf(target.volumeId));
    const policy: QuietVolume.Policy = {
      operationId: context.operationId,
      stepIdx: context.stepIdx,
      allowed: new Set(Arr.map(writers, (writer) => writer.unitId)),
    };
    const check = Effect.flatMap(QuietVolume.liveMounters(engine, [target], policy), (mounters) =>
      QuietVolume.refuseBlockers(QuietVolume.judge(mounters, policy).blockers),
    );
    // Return pre-touch refusals directly so the step releases all locks immediately.
    yield* check.pipe(
      Effect.catchTags({
        VolumeNotQuiet: (blocked) => Effect.fail(StepRefused.make({ reason: blocked.message })),
      }),
    );
    return yield* Effect.tap(work, () => check);
  });

  const sweepOf = Effect.fn("Files.sweepOf")(function* (volume: Ids.VolumeId) {
    // Read under the job's locks so no unit start can render a new managed file concurrently.
    const managed = yield* readDb.read(Managed.managedIn(volume));
    return {
      managed: Arr.map(managed, (path) => path.relPath),
      key: yield* keyRing.hmac(JOURNAL_KEY_DOMAIN, volume),
    };
  });

  const archive = Effect.fn("Files.archive")(function* (
    context: Steps.StepContext,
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
        const { managed, key } = yield* sweepOf(input.volumeId);
        const exited = yield* runContained(context, {
          ...input,
          key,
          command: workerJobOf(input, `.alloco-extract-${context.operationId}`, room, managed),
          limits: AllocoWorker.ARCHIVE_LIMITS,
          deadlineMs: archiveDeadlineMs(handles),
        });
        const said = Option.getOrUndefined(AllocoWorker.resultOf(exited.output));
        if (said?.status === "disk_full" && !hasFootprint(said.footprint)) {
          yield* host.invalidateDiskUsageCache(input.directory);
          const current = yield* volumes.measureUsage(input.volumeId);
          return archiveOutcomeOf(
            exited,
            current,
            roomOf(current, replaced.value.bytes, blockBytes),
          );
        }
        return archiveOutcomeOf(exited, usage, room);
      }),
    );
  });

  const handlers: Readonly<Record<string, Steps.StepHandler>> = {
    [HELPER_STEP]: Steps.define(HelperInput, {
      state: HelperResult,
      run: Effect.fn("Files.helper")(function* (context, input, checkpoint) {
        const done = yield* checkpoint.read;
        if (Option.isSome(done)) return;
        const ran = Effect.flatMap(sweepOf(input.volumeId), ({ managed, key }) =>
          runContained(context, { ...input, key, command: helperJobOf(input.helper, managed) }),
        );
        const result = yield* writes.exclusive(
          input.volumeId,
          beside(context, targetOf(input), ran),
        );
        yield* checkpoint.write(result);
      }),
    }),
    [ARCHIVE_STEP]: Steps.define(ArchiveInput, {
      state: ArchiveOutcome,
      run: Effect.fn("Files.archiveStep")(function* (context, input, checkpoint) {
        const done = yield* checkpoint.read;
        if (Option.isSome(done)) return;
        const outcome = yield* writes.exclusive(input.volumeId, archive(context, input));
        yield* checkpoint.write(outcome);
      }),
    }),
  };
  return handlers;
});
