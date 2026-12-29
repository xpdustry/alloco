import type { JOBS, JobName } from "@alloco/worker/WorkerJobs.ts";
import {
  EXIT_DISK_FULL,
  EXIT_REFUSED,
  PROGRESS_PREFIX,
  RESULT_PREFIX,
  WorkerResult,
} from "@alloco/worker/WorkerProtocol.ts";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { canonicalJson } from "#engine/CanonicalJson.ts";

export const WORKER_ENTRYPOINT = ["/usr/local/bin/alloco", "worker"] as const;

export const isWorker = (entrypoint: ReadonlyArray<string> | null | undefined) =>
  entrypoint?.length === WORKER_ENTRYPOINT.length &&
  WORKER_ENTRYPOINT.every((part, index) => entrypoint[index] === part);

export { EXIT_DISK_FULL, EXIT_REFUSED, PROGRESS_PREFIX, RESULT_PREFIX };

/** What a worker request runs to do `job`. */
export const job = <J extends JobName>(name: J, input: (typeof JOBS)[J]["Encoded"]) => ({
  entrypoint: WORKER_ENTRYPOINT,
  command: [name, canonicalJson(input)],
});

export const Result = WorkerResult;
export type Result = WorkerResult;

const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(Result));

/** What the worker said last: nothing if it was killed, or is none of alloco's. */
export const resultOf = (output: string): Result | undefined =>
  Option.flatMap(
    Arr.findLast(Arr.map(Str.split(output, "\n"), Str.trim), Str.startsWith(RESULT_PREFIX)),
    (line) => decodeResult(line.slice(RESULT_PREFIX.length)),
  ).pipe(Option.getOrUndefined);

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
