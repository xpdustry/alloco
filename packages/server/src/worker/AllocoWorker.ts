/**
 * Host-side protocol for the contained Node worker (`contained/`): invokes jobs as `[job, json]`,
 * reads the final `alloco-result {json}` line on stderr, and maps exit codes (`0` ok, `2` refused,
 * `3` disk full).
 */
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { canonicalJson } from "#engine/CanonicalJson.ts";

import type { JOBS, JobName } from "./contained/Jobs.ts";
import {
  EXIT_DISK_FULL,
  EXIT_REFUSED,
  JOURNAL_KEY_ENV,
  PROGRESS_PREFIX,
  RESULT_PREFIX,
} from "./contained/Protocol.ts";

export const WORKER_ENTRYPOINT = [
  "node",
  "/app/packages/server/dist/worker/contained/Main.mjs",
] as const;

export const isWorker = (entrypoint: ReadonlyArray<string> | null | undefined) =>
  entrypoint?.length === WORKER_ENTRYPOINT.length &&
  WORKER_ENTRYPOINT.every((part, index) => entrypoint[index] === part);

export { EXIT_DISK_FULL, EXIT_REFUSED, JOURNAL_KEY_ENV, PROGRESS_PREFIX, RESULT_PREFIX };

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

const Footprint = Schema.Struct({
  entries: Schema.Int,
  bytes: Schema.Int,
  inodes: Schema.Int,
  contents: Schema.Int,
});

const Skipped = Schema.Struct({ sockets: Schema.Int, devices: Schema.Int });

export const Result = Schema.Struct({
  /** `stopped`: on request, with nothing left behind. Only a compress job says so. */
  status: Schema.Literals(["ok", "refused", "disk_full", "failed", "stopped"]),
  detail: Schema.optional(Schema.String),
  footprint: Schema.optional(Footprint),
  skipped: Schema.optional(Skipped),
  /** For failed restores: whether the volume was changed. Absent means it may have been. */
  mutated: Schema.optional(Schema.Boolean),
  /** For backups: whether the copy is a snapshot for `pack` to archive. */
  snapshotted: Schema.optional(Schema.Boolean),
  /** For seeds: false when an optional seed path was absent from the image. */
  seeded: Schema.optional(Schema.Boolean),
  bytes: Schema.optional(Schema.Int),
  user: Schema.optional(Schema.Struct({ uid: Schema.Int, gid: Schema.Int })),
  /** Refusal reason: target path does not exist. */
  missing: Schema.optional(Schema.Boolean),
  /** Refusal reason: destination entry already exists. */
  exists: Schema.optional(Schema.Boolean),
  /** With `exists`: number of existing entries counted at the destination. */
  entries: Schema.optional(Schema.Int),
});
export type Result = typeof Result.Type;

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
