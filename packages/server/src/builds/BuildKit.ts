/**
 * Rootless BuildKit execution. Runs `buildctl-daemonless.sh` in a user-namespaced `builder`
 * container with the build's scratch at `/work` (checkout at `/work/src`, docker-archive exported
 * to `/work/image.tar`) and its project's build cache at `/work/buildkit`, BuildKit's state.
 */
import { type Ids, Ownership, type System } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as Lines from "#console/Lines.ts";
import { Engine } from "#engine/Engine.ts";
import type { EngineFailure } from "#engine/Errors.ts";
import { Label, objectName } from "#engine/Labels.ts";
import type { ContainerCreateSpec, EngineShape, TmpfsMount } from "#engine/Objects.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import type * as Steps from "#ops/Steps.ts";
import { KIND_DEFAULTS, SMALL_LIMITS, stepLabels } from "#worker/Specs.ts";

import { CACHE_MOUNTPOINT, keptBytesOf } from "./BuildDisks.ts";

/** Local repository prefix for built images (`alloco.local/` is reserved from user image refs). */
export const IMAGE_REPOSITORY = "alloco.local/build";

export const imageTag = (build: Ids.BuildId) => `${IMAGE_REPOSITORY}:${build}`;

/** Matches the rootless BuildKit image's `user` (uid/gid 1000) with `/etc/subuid` and `/etc/subgid` grants. */
export const BUILDER_USER = {
  uid: Ownership.containerUid(1000),
  gid: Ownership.containerGid(1000),
};

export const RESULT_PREFIX = "alloco-result ";
const SCRATCH = "/work";
const ENTRYPOINT = ["/bin/sh", "-c"];
const PROBE_TIMEOUT = Duration.seconds(60);
const FOLLOW_EVERY = Duration.millis(500);
const MiB = 1024 * 1024;
/** JVM, cargo and pnpm builds start thousands of threads; `Hardening.ts` caps any container at 4096. */
const BUILD_PIDS_LIMIT = 4096;
const TAIL_LINES = 6;

/** Covers the image's declared `VOLUME` so Docker does not create an anonymous volume (builds use `--root /work/buildkit`). */
const STATE_TMPFS: TmpfsMount = { path: "/home/user/.local/share/buildkit", sizeBytes: 64 * MiB };

/** Writable `HOME` for `buildctl` registry auth on a read-only rootfs. */
const BASE_ENV = { HOME: "/tmp", TMPDIR: "/tmp" } as const;

/**
 * BuildKit runs each `RUN` step in nested user and PID namespaces, so user commands cannot reach
 * `buildkitd`, `/work` or their files' quota project. `buildctl-daemonless.sh` stops `buildkitd` as
 * soon as its one command ends, before BuildKit's background GC would run, so the cache is pruned
 * explicitly: first so the build starts with headroom, then on any exit down to what is kept
 * between builds. A build that failed with its cache at the cap skips that trim: the node reads
 * the kernel's count (or, once BuildKit unlinked the failed step, the refusal in its output) to
 * report it out of disk and empties that cache itself. `statfs` reports a
 * directory with an inherited project quota by that quota (XFS, ext4). `buildctl prune
 * --keep-storage` counts in MB (10^6 bytes). A killed builder (timeout, cancel) runs no trap.
 */
const SCRIPT = String.raw`set -eu
cd /work
rm -f image.tar metadata.json
trim() {
  buildctl-daemonless.sh prune --all --keep-storage "$ALLOCO_KEEP_MB" > /dev/null
}
full() {
  found=$(stat -f -c '%S %b %a %c %d' "$1") || return 1
  echo "$found" | awk '{
    bytes = $1 * $2 / 100; if (bytes < 4194304) bytes = 4194304
    files = $4 / 100; if (files < 16) files = 16
    exit !($1 * $3 <= bytes || ($4 > 0 && $5 <= files))
  }'
}
trim
trap 'status=$?
trap - EXIT
if [ "$status" -eq 0 ] || ! full /work/buildkit; then
  trim || echo "Trimming the build cache failed: the next build trims it first." >&2
fi
exit "$status"' EXIT
buildctl-daemonless.sh build --progress plain --frontend dockerfile.v0 \
  --local "context=/work/src/$ALLOCO_CONTEXT" --local "dockerfile=/work/src/$ALLOCO_CONTEXT" \
  --opt "filename=$ALLOCO_DOCKERFILE" \
  --metadata-file /work/metadata.json \
  --output "type=docker,name=$ALLOCO_TAG,dest=/work/image.tar,compression=uncompressed,force-compression=true"
printf '${RESULT_PREFIX}{"imageBytes":%s,"metadata":%s}\n' \
  "$(stat -c %s /work/image.tar)" "$(tr -d '\n' < /work/metadata.json)"
`;

/** A build's context directory relative to the checkout, `.` for its root. */
export const contextPath = (context: string) => {
  const parts = Arr.filter(Str.split(context, "/"), (part) => part !== "" && part !== ".");
  return parts.length === 0 ? "." : Arr.join(parts, "/");
};

/** What the build cache keeps between builds, in BuildKit's MB. */
const keptMegabytes = (diskBytes: number) => Math.floor(keptBytesOf(diskBytes) / 1_000_000);

export interface BuildJob {
  readonly buildId: Ids.BuildId;
  /** Host directories: the build's scratch and its project's build cache. */
  readonly scratch: string;
  readonly cache: string;
  readonly network: string;
  readonly context: string;
  readonly dockerfile: string;
  readonly limits: System.BuildSettings;
}

export type BuildOutcome =
  | { readonly status: "ok"; readonly imageBytes: number; readonly digest: string }
  | {
      readonly status: "failed" | "timed_out" | "vanished";
      readonly logs: string;
      /** True if any build output line reported ENOSPC or EDQUOT. */
      readonly sawOutOfSpace?: boolean;
    };

export interface Probe {
  readonly usable: boolean;
  readonly detail: string;
}

type OutcomeTag = "WorkerFailed" | "WorkerTimedOut" | "WorkerDiskCapReached" | "WorkerVanished";
export type BuildRunFailure = Exclude<Steps.RunWorkerFailure, { readonly _tag: OutcomeTag }>;

interface Shape {
  /** Runs a rootless BuildKit probe container immediately and caches the result. */
  readonly probe: Effect.Effect<Probe, EngineFailure>;
  /** Returns the cached probe result, probing first if none has run yet. */
  readonly usable: Effect.Effect<Probe, EngineFailure>;
  /** Returns the cached probe result without running a container (safe inside transactions). */
  readonly latest: Effect.Effect<Option.Option<Probe>>;
  /** Runs or resumes a BuildKit step worker, streaming live output to `onLine` plus any missed tail on exit. */
  readonly run: (
    context: Steps.StepContext,
    job: BuildJob,
    onLine: (lines: ReadonlyArray<string>) => Effect.Effect<void>,
  ) => Effect.Effect<BuildOutcome, BuildRunFailure>;
}

export class BuildKit extends Context.Service<BuildKit, Shape>()("alloco/builds/BuildKit") {}

const Digest = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u));
const ResultLine = Schema.Struct({
  imageBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  metadata: Schema.Struct({ "containerimage.digest": Digest }),
});
const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(ResultLine));

/** Kernel ENOSPC/EDQUOT messages. BuildKit unlinks a failed step's snapshot before exit, so statfs may see the cache nearly empty. */
const OUT_OF_SPACE = /\b(?:no space left on device|disk quota exceeded)\b/iu;

const saysOutOfSpace = (line: string) => OUT_OF_SPACE.test(line);

const linesOf = (text: string) =>
  Arr.filter(Arr.map(Str.split(text, "\n"), Str.trim), Str.isNonEmpty);

const tailOf = (text: string) => Arr.join(Arr.takeRight(linesOf(text), TAIL_LINES), "\n");

const lastWith = (logs: string, prefix: string) =>
  Arr.findLast(Str.split(logs, "\n"), Str.startsWith(prefix)).pipe(
    Option.map((line) => Str.trim(line.slice(prefix.length))),
  );

const framed = (text: string) => {
  const framer = Lines.framer();
  return [...framer.push(new TextEncoder().encode(text)), ...framer.flush()];
};

/** Retained delivered-line window matching the 64 KiB harvested log tail. */
const DELIVERED_WINDOW = 64 * 1024;

/**
 * Returns lines in `harvested` not already sent in `delivered` by finding the longest suffix/prefix
 * overlap (allowing the first harvested line to be truncated at the 64 KiB tail boundary).
 */
const missed = (harvested: ReadonlyArray<string>, delivered: ReadonlyArray<string>) => {
  const overlaps = (k: number) => {
    const from = delivered.length - k;
    for (let i = 0; i < k; i += 1) {
      const kept = harvested[i] ?? "";
      const sent = delivered[from + i] ?? "";
      if (i === 0 ? !sent.endsWith(kept) : kept !== sent) return false;
    }
    return true;
  };
  for (let k = Math.min(harvested.length, delivered.length); k > 0; k -= 1) {
    if (overlaps(k)) return harvested.slice(k);
  }
  return harvested;
};

export const buildRequest = (job: BuildJob, image: string): Steps.StepWorkerRequest => ({
  kind: "buildkit",
  image,
  entrypoint: ENTRYPOINT,
  command: [SCRIPT, "buildkit"],
  env: {
    ...BASE_ENV,
    BUILDKITD_FLAGS: `--root ${SCRATCH}/${CACHE_MOUNTPOINT}`,
    ALLOCO_KEEP_MB: String(keptMegabytes(job.limits.diskBytes)),
    ALLOCO_BUILD: job.buildId,
    ALLOCO_TAG: imageTag(job.buildId),
    ALLOCO_CONTEXT: contextPath(job.context),
    ALLOCO_DOCKERFILE: job.dockerfile,
  },
  user: BUILDER_USER,
  userNamespaces: true,
  mounts: [
    { type: "folder", source: job.scratch, target: SCRATCH },
    { type: "folder", source: job.cache, target: `${SCRATCH}/${CACHE_MOUNTPOINT}` },
  ],
  tmpfs: [STATE_TMPFS],
  network: { mode: "bridge", network: job.network },
  limits: {
    cpuMillis: job.limits.cpuMillis,
    memoryBytes: job.limits.memoryBytes,
    pidsLimit: BUILD_PIDS_LIMIT,
  },
  deadlineMs: Duration.toMillis(Duration.minutes(job.limits.timeoutMinutes)),
});

type Ran = Result.Result<{ readonly logs: string }, Steps.RunWorkerFailure>;

const outcomeOf = (
  ran: Ran,
  sawOutOfSpace: boolean,
): Effect.Effect<BuildOutcome, BuildRunFailure> => {
  if (Result.isSuccess(ran)) {
    const logs = ran.success.logs;
    return Effect.succeed(
      Option.match(Option.flatMap(lastWith(logs, RESULT_PREFIX), decodeResult), {
        onNone: (): BuildOutcome => ({
          status: "failed",
          logs: `${logs}\nBuildKit reported no image.`,
        }),
        onSome: (result): BuildOutcome => ({
          status: "ok",
          imageBytes: result.imageBytes,
          digest: result.metadata["containerimage.digest"],
        }),
      }),
    );
  }
  const error = ran.failure;
  if (error._tag === "WorkerFailed" || error._tag === "WorkerDiskCapReached")
    return Effect.succeed({ status: "failed", logs: error.logs, sawOutOfSpace });
  if (error._tag === "WorkerTimedOut")
    return Effect.succeed({ status: "timed_out", logs: error.logs });
  if (error._tag === "WorkerVanished") return Effect.succeed({ status: "vanished", logs: "" });
  return Effect.fail(error);
};

const logsOf = (ran: Ran) => {
  if (Result.isSuccess(ran)) return ran.success.logs;
  return "logs" in ran.failure ? ran.failure.logs : "";
};

const stepWorker = Effect.fn("BuildKit.stepWorker")(function* (
  engine: EngineShape,
  context: Steps.StepContext,
) {
  const labels = { ...stepLabels(context.operationId, context.stepIdx), [Label.kind]: "builder" };
  for (;;) {
    const containers = yield* engine.listContainers(labels);
    const found = containers[0]?.id;
    if (found !== undefined) return found;
    yield* Effect.sleep(FOLLOW_EVERY);
  }
});

const follow = Effect.fn("BuildKit.follow")(function* (
  engine: EngineShape,
  context: Steps.StepContext,
  onLines: (lines: ReadonlyArray<string>) => Effect.Effect<void>,
) {
  const found = yield* stepWorker(engine, context);
  const framer = Lines.framer();
  yield* engine
    .logs(found, { follow: true })
    .pipe(Stream.runForEach((output) => onLines(framer.push(output.chunk))));
  yield* onLines(framer.flush());
});

export const runOn =
  (engine: EngineShape, image: string) =>
  (
    context: Steps.StepContext,
    job: BuildJob,
    onLine: (lines: ReadonlyArray<string>) => Effect.Effect<void>,
  ): Effect.Effect<BuildOutcome, BuildRunFailure> =>
    Effect.gen(function* () {
      const delivered: Array<string> = [];
      let sawOutOfSpace = false;
      const told = (lines: ReadonlyArray<string>) =>
        Effect.andThen(
          Effect.sync(() => {
            sawOutOfSpace ||= Arr.some(lines, saysOutOfSpace);
          }),
          onLine(lines),
        );
      const remember = (lines: ReadonlyArray<string>) =>
        Effect.sync(() => {
          delivered.push(...lines);
          if (delivered.length > 2 * DELIVERED_WINDOW) {
            delivered.splice(0, delivered.length - DELIVERED_WINDOW);
          }
        });
      const onLines = (lines: ReadonlyArray<string>) =>
        lines.length === 0 ? Effect.void : Effect.andThen(remember(lines), told(lines));
      const follower = yield* Effect.forkChild(
        follow(engine, context, onLines).pipe(Effect.ignore),
      );
      const ran = yield* context.runWorker(buildRequest(job, image)).pipe(Effect.result);
      yield* Fiber.interrupt(follower);
      yield* told(missed(ran.pipe(logsOf, framed), delivered));
      return yield* outcomeOf(ran, sawOutOfSpace);
    });

export interface Options {
  /** Pinned rootless BuildKit image; builds are disabled when omitted. */
  readonly builderImage: string | undefined;
}

const unusable = (detail: string): Probe => ({ usable: false, detail });

const make = Effect.fn("BuildKit.make")(function* (options: Options) {
  const engine = yield* Engine;
  const latest = yield* Ref.make(Option.none<Probe>());
  const probing = yield* LockOrder.mutex(LockOrder.Locks.buildProbe);
  const image = options.builderImage;

  const ensureImage = (ref: string) =>
    engine
      .inspectImage(ref)
      .pipe(Effect.catchTags({ EngineNotFound: () => engine.pullImage(ref) }), Effect.asVoid);

  const probeSpec = (ref: string): ContainerCreateSpec => ({
    name: objectName(engine.installation, "builder-probe"),
    kind: "builder",
    image: ref,
    user: BUILDER_USER,
    userNamespaces: true,
    capAdd: KIND_DEFAULTS.buildkit.capabilities,
    entrypoint: ["buildctl-daemonless.sh"],
    cmd: ["debug", "workers"],
    env: BASE_ENV,
    tmpfs: [STATE_TMPFS],
    resources: SMALL_LIMITS,
    network: { mode: "none" },
  });

  const probeOnce = (ref: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const spec = probeSpec(ref);
        const stale = yield* engine.listContainers({ [Label.kind]: "builder" });
        for (const container of Arr.filter(stale, (found) => found.name === spec.name)) {
          yield* engine
            .removeContainer(container.id, { force: true })
            .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
        }
        yield* ensureImage(ref);
        const id = yield* Effect.acquireRelease(engine.createContainer(spec), (created) =>
          engine.removeContainer(created, { force: true }).pipe(Effect.ignore),
        );
        yield* engine.startContainer(id);
        const exited = yield* engine.waitContainer(id).pipe(Effect.timeoutOption(PROBE_TIMEOUT));
        if (Option.isNone(exited)) return unusable("The builder probe did not finish within 60 s.");
        const logs = yield* engine.logs(id).pipe(
          Stream.map((output) => output.chunk),
          Stream.decodeText,
          Stream.mkString,
        );
        return exited.value.exitCode === 0
          ? { usable: true, detail: "Rootless BuildKit starts in its hardened builder container." }
          : unusable(`The builder probe exited ${exited.value.exitCode}: ${tailOf(logs)}`);
      }),
    ).pipe(
      Effect.catchTags({
        EngineBadRequest: (error) => Effect.succeed(unusable(error.detail)),
        EngineError: (error) => Effect.succeed(unusable(error.detail)),
        EngineNotFound: (error) => Effect.succeed(unusable(error.message)),
        EngineConflict: (error) => Effect.succeed(unusable(error.detail)),
      }),
    );

  const probe: Shape["probe"] = probing.withPermit(
    Effect.gen(function* () {
      const found =
        image === undefined
          ? unusable("No builder image is configured: set ALLOCO_BUILDER_IMAGE.")
          : yield* probeOnce(image);
      yield* Ref.set(latest, Option.some(found));
      return found;
    }),
  );

  const usable: Shape["usable"] = Effect.flatMap(Ref.get(latest), (known) =>
    Option.isSome(known) ? Effect.succeed(known.value) : probe,
  );

  const run: Shape["run"] =
    image === undefined
      ? () => Effect.succeed({ status: "failed", logs: "No builder image is configured." })
      : runOn(engine, image);

  return BuildKit.of({
    probe,
    usable,
    latest: Ref.get(latest),
    run,
  });
});

export const layer = (options: Options) => Layer.effect(BuildKit, make(options));
