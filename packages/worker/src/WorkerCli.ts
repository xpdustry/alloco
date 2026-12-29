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
  type OkPayload,
  PROGRESS_PREFIX,
  RESULT_PREFIX,
  type WorkerResult,
} from "./WorkerProtocol.ts";
import {
  DiskFull,
  isNoSpace,
  reasonOf,
  Refused,
  Stopped,
  StoppedOnRequest,
} from "./WorkerRefusals.ts";

/** The host reads only the last 64 KiB of stderr: the result line must fit. */
const MAX_DETAIL = 2048;

export interface Output {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export const verdictOf = (error: unknown): readonly [WorkerResult, number] => {
  const cause = error instanceof Stopped ? error.reason : error;
  if (cause instanceof StoppedOnRequest) return [{ status: "stopped" }, EXIT_FAILED];
  const said = {
    detail: reasonOf(cause).slice(0, MAX_DETAIL).toWellFormed(),
    ...(error instanceof Stopped ? { mutated: error.mutated } : {}),
  };
  if (cause instanceof DiskFull) {
    return [{ status: "disk_full", ...said, footprint: cause.footprint }, EXIT_DISK_FULL];
  }
  if (isNoSpace(cause)) return [{ status: "disk_full", ...said }, EXIT_DISK_FULL];
  if (cause instanceof Refused)
    return [{ status: "refused", ...said, ...cause.kind }, EXIT_REFUSED];
  return [{ status: "failed", ...said }, EXIT_FAILED];
};

interface Context {
  readonly output: Output;
  readonly stop: AbortSignal | undefined;
}

type Run = (json: string, context: Context) => OkPayload | Promise<OkPayload>;

const job = <A>(
  schema: Schema.Codec<A, unknown>,
  work: (input: A, context: Context) => OkPayload | Promise<OkPayload>,
): Run => {
  const decode = Schema.decodeResult(Schema.fromJsonString(schema), { onExcessProperty: "error" });
  return (json, context) =>
    work(
      Result.getOrThrowWith(
        decode(json),
        (error) => new Error(`the job is unreadable: ${error.message}`),
      ),
      context,
    );
};

const RUNS: { readonly [J in JobName]: Run } = {
  backup: job(JOBS.backup, backup),
  pack: job(JOBS.pack, pack),
  check: job(JOBS.check, check),
  restore: job(JOBS.restore, (input) => restore(input)),
  seed: job(JOBS.seed, seed),
  extract: job(JOBS.extract, extract),
  compress: job(JOBS.compress, (input, { output, stop }) =>
    compress(input, stop, (progress) =>
      output.stderr(`${PROGRESS_PREFIX}${JSON.stringify(progress)}\n`),
    ),
  ),
  rename: job(JOBS.rename, rename),
  remove: job(JOBS.remove, remove),
  "resolve-user": job(JOBS["resolve-user"], (input) => ({ user: resolveUser(input) })),
};

const isJob = (name: string): name is JobName => Object.hasOwn(JOBS, name);

const perform = async (args: ReadonlyArray<string>, context: Context): Promise<OkPayload> => {
  const [name = "", json, ...rest] = args;
  if (name === "probe" && json === undefined) {
    context.output.stdout(`${probe()}\n`);
    return {};
  }
  if (!isJob(name)) throw new Error(`unknown job ${JSON.stringify(name)}`);
  if (json === undefined || rest.length > 0) throw new Error("usage: alloco worker <job> <json>");
  return RUNS[name](json, context);
};

export const run = async (args: ReadonlyArray<string>, output: Output, stop?: AbortSignal) => {
  const [result, code] = await perform(args, { output, stop }).then(
    (payload): readonly [WorkerResult, number] => [{ status: "ok", ...payload }, 0],
    verdictOf,
  );
  output.stderr(`${RESULT_PREFIX}${JSON.stringify(result)}\n`);
  return code;
};
