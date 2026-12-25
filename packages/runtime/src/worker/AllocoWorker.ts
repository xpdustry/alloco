import type { JOBS, JobName } from "@alloco/worker/WorkerJobs.ts";
import {
  EXIT_DISK_FULL,
  EXIT_REFUSED,
  Footprint,
  JOURNAL_KEY_ENV,
  PROGRESS_PREFIX,
  RESULT_PREFIX,
  WorkerResult,
} from "@alloco/worker/WorkerProtocol.ts";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { canonicalJson } from "#engine/CanonicalJson.ts";

export const WORKER_ENTRYPOINT = [
  "bun",
  "--no-install",
  "--no-env-file",
  "--config=/dev/null",
  "/app/packages/server/dist/worker/contained/Main.mjs",
] as const;

export const isWorker = (entrypoint: ReadonlyArray<string> | null | undefined) =>
  entrypoint?.length === WORKER_ENTRYPOINT.length &&
  WORKER_ENTRYPOINT.every((part, index) => entrypoint[index] === part);

export { EXIT_DISK_FULL, EXIT_REFUSED, Footprint, JOURNAL_KEY_ENV, PROGRESS_PREFIX, RESULT_PREFIX };

const GiB = 1024 * 1024 * 1024;

/** Resource limits for archive workers (~250 bytes/path tracked in memory). */
export const ARCHIVE_LIMITS = { cpuMillis: 1000, memoryBytes: GiB, pidsLimit: 64 };

/**
 * What writes a backup's archive: two CPUs, for the tar and zstd's threads. A copy's writers wait
 * on it frozen and use none of theirs meanwhile; packing a snapshot is most of a backup's time.
 */
export const COPY_LIMITS = { ...ARCHIVE_LIMITS, cpuMillis: 2000 };

export const commandOf = <J extends JobName>(
  job: J,
  input: (typeof JOBS)[J]["Encoded"],
): ReadonlyArray<string> => [job, canonicalJson(input)];

export const Result = WorkerResult;
export type Result = WorkerResult;

const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(Result));

export const resultOf = (output: string): Option.Option<Result> =>
  Option.flatMap(
    Arr.findLast(Arr.map(Str.split(output, "\n"), Str.trim), Str.startsWith(RESULT_PREFIX)),
    (line) => decodeResult(line.slice(RESULT_PREFIX.length)),
  );

/** How far a running worker says it is, in bytes read. */
export const Progress = Schema.Struct({ done: Schema.Int, total: Schema.Int });
export type Progress = typeof Progress.Type;

const decodeProgress = Schema.decodeUnknownOption(Schema.fromJsonString(Progress));

export const progressOf = (line: string): Option.Option<Progress> =>
  Str.startsWith(PROGRESS_PREFIX)(line)
    ? decodeProgress(line.slice(PROGRESS_PREFIX.length))
    : Option.none();

/** A worker's output without its progress, which only means something while it runs. */
export const withoutProgress = (output: string) =>
  output.includes(PROGRESS_PREFIX)
    ? Arr.join(
        Arr.filter(Str.split(output, "\n"), (line) => Option.isNone(progressOf(line))),
        "\n",
      )
    : output;
