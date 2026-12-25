/**
 * Rootless BuildKit execution. Runs `buildctl-daemonless.sh` in a user-namespaced `builder`
 * container with the build's scratch at `/work` (checkout at `/work/src`), its project's build cache
 * at `/work/buildkit`, BuildKit's state, and a FIFO at `/out/image`, which streams the built image to
 * the node as an OCI archive.
 */
import { type Ids, Ownership, type System } from "@alloco/contract";
import * as Attached from "@alloco/core/fibers/Attached.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Lines from "@alloco/runtime/console/ConsoleLines.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import type {
  RuntimeContainer,
  ContainerId,
  EngineShape,
  EnvValue,
  TmpfsMount,
} from "@alloco/runtime/engine/EngineTypes.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Masker from "@alloco/runtime/worker/LogSecretMasker.ts";
import { KIND_DEFAULTS, SMALL_LIMITS, stepLabels } from "@alloco/runtime/worker/WorkerSpecs.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as StepDefinitions from "#ops/StepDefinitions.ts";

import * as BuildArgs from "./BuildArgs.ts";
import { CACHE_MOUNTPOINT, keptBytesOf } from "./BuildDisks.ts";
import * as RegistryAuths from "./RegistryAuths.ts";

/** Local repository prefix for built images (`alloco.local/` is reserved from user image refs). */
export const IMAGE_REPOSITORY = "alloco.local/build";

export const imageTag = (build: Ids.BuildId) => `${IMAGE_REPOSITORY}:${build}`;

/** Matches the rootless BuildKit image's `user` (uid/gid 1000) with `/etc/subuid` and `/etc/subgid` grants. */
export const BUILDER_USER = {
  uid: Ownership.containerUid(1000),
  gid: Ownership.containerGid(1000),
};

/** What `buildctl` writes about the image it exported. */
const RESULT_FILE = "metadata.json";
const RESULT_MAX_BYTES = 64 * 1024;
const SCRATCH = "/work";
const OUT = "/out";
const ENTRYPOINT = ["/bin/sh", "-c"];
const PROBE_TIMEOUT = Duration.seconds(60);
const FOLLOW_EVERY = Duration.millis(500);
const MiB = 1024 * 1024;
/** JVM, cargo and pnpm builds start thousands of threads; `Hardening.ts` caps any container at 4096. */
const BUILD_PIDS_LIMIT = 4096;
const TAIL_LINES = 6;

/** `rootlesskit` keeps its state here, on a read-only rootfs (BuildKit's own is `--root /work/buildkit`). */
const STATE_TMPFS: TmpfsMount = { path: "/home/user/.local/share/buildkit", sizeBytes: 64 * MiB };

/** Writable `HOME` for `buildctl` registry auth on a read-only rootfs. */
const BASE_ENV = { HOME: "/tmp", TMPDIR: "/tmp" } as const;

/**
 * `buildctl` signs pulls in from `$DOCKER_CONFIG/config.json`. The node hands that file's content in
 * `ALLOCO_DOCKER_AUTH`; it is written into a 0700 directory on the container's `/run` tmpfs, which
 * the exit trap, set before that directory exists, removes. Build flags (`--opt build-arg:...`,
 * `--secret ...`) arrive as the script's arguments; secret values only in the environment
 * `--secret ...,env=` names. BuildKit describes its image in `/work/metadata.json`, never the log,
 * so masking the log cannot garble it.
 *
 * The script holds both ends of the image FIFO open, so a build outlives an alloco restart: without
 * a reader, `buildctl` waits on a full pipe instead of dying of `SIGPIPE`.
 *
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
rm -f ${RESULT_FILE}
exec 3<> ${OUT}/image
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
auth_dir=
trap 'status=$?
trap - EXIT
if [ -n "$auth_dir" ]; then rm -rf "$auth_dir"; fi
if [ "$status" -eq 0 ] || ! full /work/buildkit; then
  trim || echo "Trimming the build cache failed: the next build trims it first." >&2
fi
exit "$status"' EXIT
if [ -n "${"$"}{ALLOCO_DOCKER_AUTH:-}" ]; then
  auth_dir=$(umask 077 && mktemp -d /run/docker.XXXXXX)
  (umask 077 && printf '%s' "$ALLOCO_DOCKER_AUTH" > "$auth_dir/config.json")
  export DOCKER_CONFIG="$auth_dir"
fi
unset ALLOCO_DOCKER_AUTH
trim
buildctl-daemonless.sh build --progress plain --frontend dockerfile.v0 \
  --local "context=/work/src/$ALLOCO_CONTEXT" --local "dockerfile=/work/src/$ALLOCO_CONTEXT" \
  --opt "filename=$ALLOCO_DOCKERFILE" \
  --metadata-file /work/${RESULT_FILE} \
  --output "type=oci,name=$ALLOCO_TAG,dest=-,compression=zstd" \
  "$@" > ${OUT}/image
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
  /** Host directory of the FIFO the built image leaves through. */
  readonly pipe: string;
  readonly network: string;
  readonly context: string;
  readonly dockerfile: string;
  readonly limits: System.BuildSettings;
  readonly args: ReadonlyArray<BuildArgs.Opened>;
  /** Every registry credential its pulls may sign in with, by registry host. */
  readonly registries: RegistryAuths.ByHost;
}

/** Env var a secret argument reaches `buildctl --secret` through. */
const secretEnv = (name: string) => `ALLOCO_SECRET_${name}`;

/** `buildctl build` flags for `args`: a `--build-arg` per plain one, a `--secret` per secret one. */
const buildFlags = (args: ReadonlyArray<BuildArgs.Opened>): ReadonlyArray<string> =>
  Arr.flatMap(args, (arg) =>
    "plain" in arg
      ? ["--opt", `build-arg:${arg.name}=${arg.plain}`]
      : ["--secret", `id=${arg.name},env=${secretEnv(arg.name)}`],
  );

const secretEnvOf = (job: BuildJob): Record<string, EnvValue> => {
  const env: Record<string, EnvValue> = {};
  for (const arg of job.args) {
    if ("secret" in arg) env[secretEnv(arg.name)] = { secret: arg.secret, version: arg.version };
  }
  if (Object.keys(job.registries).length > 0) {
    env["ALLOCO_DOCKER_AUTH"] = {
      secret: RegistryAuths.dockerConfig(job.registries),
      version: "registry-auth",
    };
  }
  return env;
};

/** Every secret value `job` hands the builder, as its logs must never show them. */
const redactionsOf = (job: BuildJob) => [
  ...BuildArgs.redactions(job.args),
  ...RegistryAuths.redactions(job.registries),
];

export type BuildOutcome =
  | { readonly status: "ok"; readonly digest: string }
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
export type BuildRunFailure = Exclude<
  StepDefinitions.RunWorkerFailure,
  { readonly _tag: OutcomeTag }
>;

interface Shape {
  /** Runs a rootless BuildKit probe container immediately and caches the result. */
  readonly probe: Effect.Effect<Probe, EngineFailure>;
  /** Returns the cached probe result, probing first if none has run yet. */
  readonly usable: Effect.Effect<Probe, EngineFailure>;
  readonly latest: Effect.Effect<Option.Option<Probe>>;
  /** Runs or resumes a BuildKit step worker, streaming live output to `onLine` plus any missed tail on exit. */
  readonly run: (
    context: StepDefinitions.StepContext,
    job: BuildJob,
    onLine: (lines: ReadonlyArray<string>) => Effect.Effect<void>,
  ) => Effect.Effect<BuildOutcome, BuildRunFailure>;
}

export class BuildKit extends Context.Service<BuildKit, Shape>()("alloco/builds/BuildKit") {}

const Digest = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u));
const Exported = Schema.Struct({ "containerimage.digest": Digest });
const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(Exported));

/** Kernel ENOSPC/EDQUOT messages. BuildKit unlinks a failed step's snapshot before exit, so statfs may see the cache nearly empty. */
const OUT_OF_SPACE = /\b(?:no space left on device|disk quota exceeded)\b/iu;

const saysOutOfSpace = (line: string) => OUT_OF_SPACE.test(line);

const linesOf = (text: string) =>
  Arr.filter(Arr.map(Str.split(text, "\n"), Str.trim), Str.isNonEmpty);

const tailOf = (text: string) => Arr.join(Arr.takeRight(linesOf(text), TAIL_LINES), "\n");

const framed = (text: string): ReadonlyArray<string> => {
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

export const buildRequest = (job: BuildJob, image: string): StepDefinitions.StepWorkerRequest => ({
  kind: "buildkit",
  image,
  entrypoint: ENTRYPOINT,
  command: [SCRIPT, "buildkit", ...buildFlags(job.args)],
  env: {
    ...secretEnvOf(job),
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
    { type: "folder", source: job.pipe, target: OUT, readOnly: true },
  ],
  tmpfs: [STATE_TMPFS],
  network: { mode: "bridge", network: job.network },
  limits: {
    cpuMillis: job.limits.cpuMillis,
    memoryBytes: job.limits.memoryBytes,
    pidsLimit: BUILD_PIDS_LIMIT,
  },
  deadlineMs: Duration.toMillis(Duration.minutes(job.limits.timeoutMinutes)),
  redact: redactionsOf(job),
});

type Ran = Result.Result<{ readonly logs: string }, StepDefinitions.RunWorkerFailure>;

/** The typed result a build that exited 0 left, as JSON text; `logs` is that build's masked log. */
export type ResultReader = (job: BuildJob, logs: string) => Effect.Effect<Option.Option<string>>;

/** Reads what BuildKit wrote about its image into the job's scratch. */
const scratchResult =
  (host: Host["Service"]): ResultReader =>
  (job) =>
    host.readFile(job.scratch, RESULT_FILE, { maxBytes: RESULT_MAX_BYTES }).pipe(
      Effect.map(Option.map((read) => new TextDecoder().decode(read.content))),
      Effect.catch((error) =>
        Effect.as(Effect.logWarning("the build result could not be read", error), Option.none()),
      ),
    );

const outcomeOf = (
  ran: Ran,
  sawOutOfSpace: boolean,
  result: Effect.Effect<Option.Option<string>>,
): Effect.Effect<BuildOutcome, BuildRunFailure> => {
  if (Result.isSuccess(ran)) {
    const logs = ran.success.logs;
    return Effect.map(result, (text) =>
      Option.match(Option.flatMap(text, decodeResult), {
        onNone: (): BuildOutcome => ({
          status: "failed",
          logs: `${logs}\nBuildKit reported no image.`,
        }),
        onSome: (found): BuildOutcome => ({
          status: "ok",
          digest: found["containerimage.digest"],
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

/**
 * Looks for the step's builder until it started, as a log ends until its container has. Untraced,
 * as the looks only add noise.
 */
const stepWorker = (engine: EngineShape, context: StepDefinitions.StepContext) =>
  engine
    .listContainers({
      ...stepLabels(context.operationId, context.stepIdx),
      [Label.kind]: "builder",
    })
    .pipe(
      Effect.map((containers) => containers.find(({ state }) => state !== "created")?.id),
      Effect.tap((found) => (found === undefined ? Effect.sleep(FOLLOW_EVERY) : Effect.void)),
      Effect.withTracerEnabled(false),
      Loops.repeat({
        until: (found: ContainerId | undefined): found is ContainerId => found !== undefined,
      }),
    );

/** Streams the builder's output to `onLines`, masked before it is cut into lines. */
const follow = Effect.fn("BuildKit.follow")(function* (
  engine: EngineShape,
  context: StepDefinitions.StepContext,
  redact: ReadonlyArray<Redacted.Redacted<string>>,
  onLines: (lines: ReadonlyArray<string>) => Effect.Effect<void>,
) {
  const found = yield* stepWorker(engine, context);
  const decoder = new TextDecoder("utf-8");
  const encoder = new TextEncoder();
  const masker = Masker.masker(redact);
  const framer = Lines.framer();
  const pushed = (text: string) => framer.push(encoder.encode(masker.push(text)));
  yield* engine
    .logs(found, { follow: true })
    .pipe(Loops.each((output) => onLines(pushed(decoder.decode(output.chunk, { stream: true })))));
  yield* onLines([
    ...pushed(decoder.decode()),
    ...framer.push(encoder.encode(masker.flush())),
    ...framer.flush(),
  ]);
});

export const runOn =
  (engine: EngineShape, image: string, readResult: ResultReader) =>
  (
    context: StepDefinitions.StepContext,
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
      // The runner masks the harvested log (`redact`) before cutting its tail.
      const ran = yield* context
        .runWorker(buildRequest(job, image))
        .pipe(
          Effect.result,
          Attached.alongside(
            follow(engine, context, redactionsOf(job), onLines).pipe(Effect.ignore),
          ),
        );
      const logs = logsOf(ran);
      yield* told(missed(framed(logs), delivered));
      return yield* outcomeOf(ran, sawOutOfSpace, readResult(job, logs));
    });

export interface Options {
  /** Pinned rootless BuildKit image; builds are disabled when omitted. */
  readonly builderImage: string | undefined;
}

const unusable = (detail: string): Probe => ({ usable: false, detail });

const make = Effect.fn("BuildKit.make")(function* (options: Options) {
  const engine = yield* Engine;
  const host = yield* Host;
  const latest = yield* Ref.make(Option.none<Probe>());
  const probing = yield* Lease.mutex(LockOrder.Locks.buildProbe);
  const image = options.builderImage;

  const ensureImage = (ref: string) =>
    engine
      .inspectImage(ref)
      .pipe(Effect.catchTags({ EngineNotFound: () => engine.pullImage(ref) }), Effect.asVoid);

  const probeSpec = (ref: string): RuntimeContainer => ({
    name: objectName(engine.installation, "builder-probe"),
    kind: "builder",
    image: ref,
    readOnlyRootfs: true,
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

  const probe: Shape["probe"] = probing.use(() =>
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
      : runOn(engine, image, scratchResult(host));

  return BuildKit.of({
    probe,
    usable,
    latest: Ref.get(latest),
    run,
  });
});

export const layer = (options: Options) => Layer.effect(BuildKit, make(options));
