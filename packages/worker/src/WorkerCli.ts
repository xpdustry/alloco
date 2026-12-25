import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { compress } from "./Compress.ts";
import { extract } from "./Extract.ts";
import { remove, rename } from "./FileMutations.ts";
import { resolveUser } from "./PasswdUsers.ts";
import { probe } from "./Probe.ts";
import { seed } from "./Seed.ts";
import { backup, check, pack, restore } from "./VolumeArchiveJobs.ts";
import { JOBS, type JobName } from "./WorkerJobs.ts";
import {
  EXIT_DISK_FULL,
  EXIT_FAILED,
  EXIT_REFUSED,
  type FailureResult,
  JOURNAL_KEY_ENV,
  type OkPayload,
  PROGRESS_PREFIX,
  RESULT_PREFIX,
  type WorkerResult,
} from "./WorkerProtocol.ts";
import {
  DiskFull,
  Exists,
  hasFootprint,
  isNoSpace,
  Missing,
  reasonOf,
  Refused,
  Stopped,
  StoppedOnRequest,
} from "./WorkerRefusals.ts";

// Bound detail length so the final result line always fits inside the host's 64 KiB stderr tail.
export const MAX_DETAIL = 2048;
const ELLIPSIS = "…";

export const boundedDetail = (detail: string): string => {
  const bytes = Buffer.from(detail, "utf8");
  if (bytes.length <= MAX_DETAIL) return detail;
  let cut = MAX_DETAIL - Buffer.byteLength(ELLIPSIS);
  while (cut > 0 && ((bytes[cut] ?? 0) & 0xc0) === 0x80) cut -= 1;
  return `${bytes.subarray(0, cut).toString("utf8")}${ELLIPSIS}`;
};

export interface Output {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const result = (output: Output, payload: WorkerResult) => {
  const bounded: WorkerResult =
    "detail" in payload && typeof payload.detail === "string"
      ? { ...payload, detail: boundedDetail(payload.detail) }
      : payload;
  output.stderr(`${RESULT_PREFIX}${JSON.stringify(bounded)}\n`);
};

export const verdictOf = (error: unknown): readonly [FailureResult, number] => {
  const extra = error instanceof Stopped ? { mutated: error.mutated } : {};
  const cause = error instanceof Stopped ? error.reason : error;
  if (cause instanceof DiskFull) {
    return [
      {
        ...extra,
        status: "disk_full",
        detail: cause.detail,
        ...(hasFootprint(cause) ? { footprint: cause.footprint } : {}),
      },
      EXIT_DISK_FULL,
    ];
  }
  if (isNoSpace(cause)) {
    return [{ ...extra, status: "disk_full", detail: reasonOf(cause) }, EXIT_DISK_FULL];
  }
  if (cause instanceof StoppedOnRequest) return [{ status: "stopped" }, EXIT_FAILED];
  if (cause instanceof Refused) {
    const which =
      cause instanceof Missing
        ? { missing: true }
        : cause instanceof Exists
          ? { exists: true, ...(cause.entries === undefined ? {} : { entries: cause.entries }) }
          : {};
    return [{ ...extra, ...which, status: "refused", detail: cause.detail }, EXIT_REFUSED];
  }
  return [{ ...extra, status: "failed", detail: reasonOf(cause) }, EXIT_FAILED];
};

const strict = { onExcessProperty: "error" } as const;

type JobDecoders = {
  readonly [J in JobName]: (
    input: unknown,
  ) => Result.Result<(typeof JOBS)[J]["Type"], Schema.SchemaError>;
};

const decoders: JobDecoders = {
  backup: Schema.decodeUnknownResult(Schema.fromJsonString(JOBS.backup), strict),
  pack: Schema.decodeUnknownResult(Schema.fromJsonString(JOBS.pack), strict),
  check: Schema.decodeUnknownResult(Schema.fromJsonString(JOBS.check), strict),
  restore: Schema.decodeUnknownResult(Schema.fromJsonString(JOBS.restore), strict),
  seed: Schema.decodeUnknownResult(Schema.fromJsonString(JOBS.seed), strict),
  extract: Schema.decodeUnknownResult(Schema.fromJsonString(JOBS.extract), strict),
  compress: Schema.decodeUnknownResult(Schema.fromJsonString(JOBS.compress), strict),
  rename: Schema.decodeUnknownResult(Schema.fromJsonString(JOBS.rename), strict),
  remove: Schema.decodeUnknownResult(Schema.fromJsonString(JOBS.remove), strict),
  "resolve-user": Schema.decodeUnknownResult(Schema.fromJsonString(JOBS["resolve-user"]), strict),
};

const unreadable = Result.getOrThrowWith(
  (error: Schema.SchemaError) => new Error(`the job is unreadable: ${error.message}`),
);

const KEY_HEX = /^[0-9a-f]{64}$/u;

const keyOf = (env: Env) => {
  const hex = env[JOURNAL_KEY_ENV] ?? "";
  if (!KEY_HEX.test(hex)) throw new Error(`the job needs ${JOURNAL_KEY_ENV}: 32 bytes as hex`);
  return Buffer.from(hex, "hex");
};

export type Env = Readonly<Record<string, string | undefined>>;

const runJob = (
  job: JobName,
  json: string,
  env: Env,
  output: Output,
  stop: AbortSignal | undefined,
): Promise<OkPayload> => {
  switch (job) {
    case "backup":
      return decoders.backup(json).pipe(unreadable, backup);
    case "pack":
      return decoders.pack(json).pipe(unreadable, pack);
    case "check":
      return decoders.check(json).pipe(unreadable, check);
    case "restore":
      return decoders.restore(json).pipe(unreadable, (input) => restore(input));
    case "seed":
      return decoders.seed(json).pipe(unreadable, seed);
    case "extract":
      return decoders.extract(json).pipe(unreadable, (input) => extract(input, keyOf(env)));
    case "compress":
      return decoders
        .compress(json)
        .pipe(unreadable, (input) =>
          compress(input, keyOf(env), stop, (progress) =>
            output.stderr(`${PROGRESS_PREFIX}${JSON.stringify(progress)}\n`),
          ),
        );
    case "rename":
      return decoders
        .rename(json)
        .pipe(unreadable, (input) => Promise.resolve(rename(input, keyOf(env))));
    case "remove":
      return decoders
        .remove(json)
        .pipe(unreadable, (input) => Promise.resolve(remove(input, keyOf(env))));
    case "resolve-user":
      return decoders["resolve-user"](json).pipe(unreadable, (input) =>
        Promise.resolve({ user: resolveUser(input) }),
      );
  }
};

const isJob = (name: string): name is JobName => Object.hasOwn(JOBS, name);

const USAGE =
  "usage: alloco-worker <backup|pack|check|restore|seed|extract|compress|rename|remove|resolve-user|probe> …";

export const run = async (
  args: ReadonlyArray<string>,
  output: Output,
  env: Env,
  stop?: AbortSignal,
): Promise<number> => {
  const [job, ...rest] = args;
  const finish = (payload: OkPayload) => {
    result(output, { ...payload, status: "ok" });
    return 0;
  };
  try {
    if (job === undefined) throw new Error(USAGE);
    if (job === "probe") {
      if (rest.length !== 0) throw new Error("usage: alloco-worker probe");
      output.stdout(`${await probe()}\n`);
      return finish({});
    }
    if (!isJob(job)) throw new Error(`unknown job ${JSON.stringify(job)}`);
    const [json] = rest;
    if (json === undefined || rest.length !== 1)
      throw new Error("usage: alloco-worker <job> <json>");
    return finish(await runJob(job, json, env, output, stop));
  } catch (error) {
    const [verdict, code] = verdictOf(error);
    result(output, verdict);
    return code;
  }
};
