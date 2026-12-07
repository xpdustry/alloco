/**
 * Rootless BuildKit execution and image export. Runs `buildctl-daemonless.sh` in a user-namespaced
 * `builder` container with scratch mounted at `/work` (source at `/work/src`, state at
 * `/work/buildkit`, exported docker-archive at `/work/image.tar`), then streams `image.tar` back
 * via a read-only helper container.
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
import type * as Scope from "effect/Scope";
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

import { BuildImageInvalid } from "./Errors.ts";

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
const STDERR_KEPT = 16 * 1024;
/** JVM, cargo and pnpm builds start thousands of threads; `Hardening.ts` caps any container at 4096. */
const BUILD_PIDS_LIMIT = 4096;
const TAIL_LINES = 6;

/** Covers the image's declared `VOLUME` so Docker does not create an anonymous volume (builds use `--root /work/buildkit`). */
const STATE_TMPFS: TmpfsMount = { path: "/home/user/.local/share/buildkit", sizeBytes: 64 * MiB };

/** Writable `HOME` for `buildctl` registry auth on a read-only rootfs. */
const BASE_ENV = { HOME: "/tmp", TMPDIR: "/tmp" } as const;

/**
 * BuildKit isolates each `RUN` step in its own PID namespace so user commands cannot reach
 * `buildkitd` or `image.tar`. Disk usage is monitored externally via `watchDisk` because in-container
 * processes cannot measure subordinate-UID files or fork if a step exhausts PIDs.
 */
const SCRIPT = String.raw`set -eu
cd /work
rm -f image.tar metadata.json
buildctl-daemonless.sh build --progress plain --frontend dockerfile.v0 \
  --local "context=/work/src/$ALLOCO_CONTEXT" --local "dockerfile=/work/src/$ALLOCO_CONTEXT" \
  --opt "filename=$ALLOCO_DOCKERFILE" \
  --metadata-file /work/metadata.json \
  --output "type=docker,name=$ALLOCO_TAG,dest=/work/image.tar,compression=uncompressed,force-compression=true"
printf '${RESULT_PREFIX}{"imageBytes":%s,"metadata":%s}\n' \
  "$(stat -c %s /work/image.tar)" "$(tr -d '\n' < /work/metadata.json)"
`;

const WATCH_EVERY = Duration.seconds(5);
const UNSIZED_LIMIT = 12;

const DISK_FULL_LINE = "No space left on device: the build passed its disk limit.";
const UNSIZED_LINE = "The build's disk use could not be measured.";

/** A build's context directory relative to the checkout, `.` for its root. */
export const contextPath = (context: string) => {
  const parts = Arr.filter(Str.split(context, "/"), (part) => part !== "" && part !== ".");
  return parts.length === 0 ? "." : Arr.join(parts, "/");
};

export interface BuildJob {
  readonly buildId: Ids.BuildId;
  readonly scratchVolume: string;
  readonly network: string;
  readonly context: string;
  readonly dockerfile: string;
  readonly limits: System.BuildSettings;
}

export type ImageJob = Pick<BuildJob, "buildId" | "scratchVolume">;

export type BuildOutcome =
  | { readonly status: "ok"; readonly imageBytes: number; readonly digest: string }
  | {
      readonly status: "failed" | "disk_full" | "timed_out" | "vanished";
      readonly logs: string;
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
  /** Streams the exported docker-archive of exact length `imageBytes` for the lifetime of the scope. */
  readonly image: (
    job: ImageJob,
    imageBytes: number,
  ) => Effect.Effect<
    Stream.Stream<Uint8Array, BuildImageInvalid | EngineFailure>,
    EngineFailure,
    Scope.Scope
  >;
}

export class BuildKit extends Context.Service<BuildKit, Shape>()("alloco/builds/BuildKit") {}

const Digest = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u));
const ResultLine = Schema.Struct({
  imageBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  metadata: Schema.Struct({ "containerimage.digest": Digest }),
});
const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(ResultLine));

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
    BUILDKITD_FLAGS: `--root ${SCRATCH}/buildkit`,
    ALLOCO_BUILD: job.buildId,
    ALLOCO_TAG: imageTag(job.buildId),
    ALLOCO_CONTEXT: contextPath(job.context),
    ALLOCO_DOCKERFILE: job.dockerfile,
  },
  user: BUILDER_USER,
  userNamespaces: true,
  mounts: [{ type: "volume", name: job.scratchVolume, target: SCRATCH }],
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

const outcomeOf = (ran: Ran): Effect.Effect<BuildOutcome, BuildRunFailure> => {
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
  if (error._tag === "WorkerFailed") return Effect.succeed({ status: "failed", logs: error.logs });
  if (error._tag === "WorkerDiskCapReached")
    return Effect.succeed({ status: "disk_full", logs: error.logs });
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

type Stopped = "disk_full" | "unsized";

/** Polls scratch volume size via the engine and kills the worker if it exceeds `diskBytes` or stays unmeasurable. */
const watchDisk = Effect.fn("BuildKit.watchDisk")(function* (
  engine: EngineShape,
  context: Steps.StepContext,
  job: BuildJob,
  stopped: Ref.Ref<Option.Option<Stopped>>,
) {
  let unsized = 0;
  for (;;) {
    yield* Effect.sleep(WATCH_EVERY);
    const size = yield* engine
      .volumeSize(job.scratchVolume)
      .pipe(Effect.orElseSucceed(() => Option.none<number>()));
    unsized = Option.isSome(size) ? 0 : unsized + 1;
    const why: Option.Option<Stopped> = Option.isSome(size)
      ? size.value > job.limits.diskBytes
        ? Option.some("disk_full")
        : Option.none()
      : unsized >= UNSIZED_LIMIT
        ? Option.some("unsized")
        : Option.none();
    if (Option.isNone(why)) continue;
    yield* Ref.update(
      stopped,
      Option.orElse(() => why),
    );
    yield* stepWorker(engine, context).pipe(
      Effect.flatMap((worker) => engine.killContainer(worker)),
      Effect.ignore,
    );
  }
});

const stoppedOutcome = (why: Stopped, logs: string): BuildOutcome =>
  why === "disk_full"
    ? { status: "disk_full", logs: `${logs}\n${DISK_FULL_LINE}` }
    : { status: "failed", logs: `${logs}\n${UNSIZED_LINE}` };

export const runOn =
  (engine: EngineShape, image: string) =>
  (
    context: Steps.StepContext,
    job: BuildJob,
    onLine: (lines: ReadonlyArray<string>) => Effect.Effect<void>,
  ): Effect.Effect<BuildOutcome, BuildRunFailure> =>
    Effect.gen(function* () {
      const delivered: Array<string> = [];
      const remember = (lines: ReadonlyArray<string>) =>
        Effect.sync(() => {
          delivered.push(...lines);
          if (delivered.length > 2 * DELIVERED_WINDOW) {
            delivered.splice(0, delivered.length - DELIVERED_WINDOW);
          }
        });
      const onLines = (lines: ReadonlyArray<string>) =>
        lines.length === 0 ? Effect.void : Effect.andThen(remember(lines), onLine(lines));
      const stopped = yield* Ref.make(Option.none<Stopped>());
      const follower = yield* Effect.forkChild(
        follow(engine, context, onLines).pipe(Effect.ignore),
      );
      const watcher = yield* Effect.forkChild(watchDisk(engine, context, job, stopped));
      const ran = yield* context.runWorker(buildRequest(job, image)).pipe(Effect.result);
      yield* Fiber.interrupt(watcher);
      yield* Fiber.interrupt(follower);
      yield* onLine(missed(ran.pipe(logsOf, framed), delivered));
      const why = yield* Ref.get(stopped);
      if (Option.isNone(why)) return yield* outcomeOf(ran);
      yield* onLine([why.value === "disk_full" ? DISK_FULL_LINE : UNSIZED_LINE]);
      return stoppedOutcome(why.value, logsOf(ran));
    });

/** Offline, read-only helper container that streams `/work/image.tar` to stdout. */
export const readerSpec = (
  installation: string,
  workerImage: string,
  job: ImageJob,
): ContainerCreateSpec => ({
  name: objectName(installation, job.buildId, "image-read"),
  kind: "helper",
  labels: { [Label.build]: job.buildId },
  image: workerImage,
  user: BUILDER_USER,
  entrypoint: ["/bin/cat", "--", `${SCRATCH}/image.tar`],
  resources: { cpuMillis: 1000, memoryBytes: 256 * MiB, pidsLimit: 64 },
  mounts: [{ type: "volume", name: job.scratchVolume, target: SCRATCH, readOnly: true }],
  network: { mode: "none" },
  streamsOutput: true,
});

/**
 * Streams `image.tar` from a fresh reader container (removing any leftover container first).
 * Fails with `BuildImageInvalid` if output length differs from `imageBytes` or the reader exits non-zero.
 */
export const archiveOf = Effect.fn("BuildKit.archiveOf")(function* (
  engine: EngineShape,
  spec: ContainerCreateSpec,
  imageBytes: number,
): Effect.fn.Return<
  Stream.Stream<Uint8Array, BuildImageInvalid | EngineFailure>,
  EngineFailure,
  Scope.Scope
> {
  const left = yield* engine.listContainers({ ...spec.labels, [Label.kind]: spec.kind });
  for (const found of Arr.filter(left, (container) => container.name === spec.name)) {
    yield* engine
      .removeContainer(found.id, { force: true })
      .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
  }
  const id = yield* Effect.acquireRelease(engine.createContainer(spec), (container) =>
    engine.removeContainer(container, { force: true }).pipe(Effect.ignore),
  );
  // Attach before starting so stdout bytes are never missed.
  const session = yield* engine.attach(id);
  yield* engine.startContainer(id);
  const decoder = new TextDecoder();
  let stderr = "";
  let sent = 0;
  const refused = (detail: string) => BuildImageInvalid.make({ detail });
  const ended = Effect.gen(function* () {
    const { exitCode } = yield* engine.waitContainer(id);
    stderr = (stderr + decoder.decode()).slice(-STDERR_KEPT);
    if (exitCode !== 0) {
      const said = tailOf(stderr);
      return yield* refused(`reading it exited ${exitCode}${said === "" ? "" : `: ${said}`}`);
    }
    if (sent !== imageBytes) {
      return yield* refused(`it holds ${sent} bytes, not the ${imageBytes} the build reported`);
    }
  });
  return session.output.pipe(
    Stream.tap((output) =>
      Effect.sync(() => {
        if (output.stream !== "stderr") return;
        stderr = (stderr + decoder.decode(output.chunk, { stream: true })).slice(-STDERR_KEPT);
      }),
    ),
    Stream.filterMap((output) =>
      output.stream === "stdout" ? Result.succeed(output.chunk) : Result.fail(output),
    ),
    Stream.mapEffect((chunk) => {
      sent += chunk.length;
      return sent > imageBytes
        ? Effect.fail(refused(`it holds more than the ${imageBytes} bytes the build reported`))
        : Effect.succeed(chunk);
    }),
    Stream.concat(ended.pipe(Stream.fromEffect, Stream.drain)),
  );
});

export interface Options {
  /** Pinned rootless BuildKit image; builds are disabled when omitted. */
  readonly builderImage: string | undefined;
  /** Pinned alloco worker image used for the image-reader helper container. */
  readonly workerImage: string;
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
    image: (job, imageBytes) =>
      archiveOf(engine, readerSpec(engine.installation, options.workerImage, job), imageBytes),
  });
});

export const layer = (options: Options) => Layer.effect(BuildKit, make(options));
