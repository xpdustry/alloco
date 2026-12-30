/**
 * Rootless BuildKit. Runs `buildctl-daemonless.sh` in a user-namespaced `builder` container with the
 * build's scratch at `/work` (checkout at `/work/src`), its project's cache at `/work/buildkit`, and
 * a FIFO at `/out/image`, which streams the built image to the node as an OCI archive.
 */
import { Builds as Wire, type Ids, Ownership, type System } from "@alloco/contract";
import * as Attached from "@alloco/core/fibers/Attached.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Lines from "@alloco/runtime/console/ConsoleLines.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import * as Policy from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import type {
  ContainerId,
  EngineShape,
  EnvValue,
  TmpfsMount,
} from "@alloco/runtime/engine/EngineTypes.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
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
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import buildkit from "#shell/buildkit.sh" with { type: "text" };

import { CACHE_MOUNTPOINT, keptBytesOf } from "./BuildDisks.ts";

export const IMAGE_REPOSITORY = Wire.BUILT_IMAGE_REPOSITORY;
export const imageTag = Wire.builtImage;

/** Matches the rootless BuildKit image's `user` (uid/gid 1000) with `/etc/subuid` and `/etc/subgid` grants. */
export const BUILDER_USER = {
  uid: Ownership.containerUid(1000),
  gid: Ownership.containerGid(1000),
};

const SCRATCH = "/work";
const PROBE_TIMEOUT = Duration.seconds(60);
const FOLLOW_EVERY = Duration.millis(500);
const MiB = 1024 * 1024;
/** JVM, cargo and pnpm builds start thousands of threads; `Hardening.ts` caps any container at 4096. */
const BUILD_PIDS_LIMIT = 4096;
/** A worker's harvested log is its last 64 KiB. */
const HARVESTED = 64 * 1024;

/** `rootlesskit` keeps its state here, on a read-only rootfs. */
const STATE_TMPFS: TmpfsMount = { path: "/home/user/.local/share/buildkit", sizeBytes: 64 * MiB };
const BASE_ENV = { HOME: "/tmp", TMPDIR: "/tmp" } as const;

/** A build's context directory relative to the checkout, `.` for its root. */
export const contextPath = (context: string) =>
  Arr.join(
    Arr.filter(Str.split(context, "/"), (part) => part !== "" && part !== "."),
    "/",
  ) || ".";

/** The last lines a program printed, as an error shows them. */
export const tailOf = (logs: string) =>
  Arr.takeRight(Arr.filter(Arr.map(Str.split(logs, "\n"), Str.trim), Str.isNonEmpty), 6);

export type BuildArg =
  | { readonly name: string; readonly plain: string }
  | {
      readonly name: string;
      readonly secret: Redacted.Redacted<string>;
      readonly version: Ids.SecretVersionId;
    };

export interface BuildJob {
  readonly buildId: Ids.BuildId;
  /** Host directories: the build's scratch, its project's cache, and the image's FIFO. */
  readonly scratch: string;
  readonly cache: string;
  readonly pipe: string;
  readonly network: string;
  readonly context: string;
  readonly dockerfile: string;
  /** The Dockerfile itself, for a build without a checkout. */
  readonly dockerfileContent: string | null;
  readonly limits: System.BuildSettings;
  readonly args: ReadonlyArray<BuildArg>;
  /** What its pulls may sign in with, by registry host. */
  readonly registries: Readonly<
    Record<string, { readonly username: string; readonly password: Redacted.Redacted<string> }>
  >;
}

const secretEnv = (name: string) => `ALLOCO_SECRET_${name}`;

/** BuildKit looks Docker Hub up under its v1 index URL, and every other registry by its host. */
const registryKey = (host: string) => (host === "docker.io" ? "https://index.docker.io/v1/" : host);

export const buildRequest = (job: BuildJob, image: string): StepDefinitions.StepWorkerRequest => {
  const { limits } = job;
  const logins = Arr.map(Object.entries(job.registries), ([host, { username, password }]) => ({
    key: registryKey(host),
    password,
    auth: Buffer.from(`${username}:${Redacted.value(password)}`).toString("base64"),
  }));
  const secrets: Record<string, EnvValue> = {};
  for (const arg of job.args) {
    if ("secret" in arg)
      secrets[secretEnv(arg.name)] = { secret: arg.secret, version: arg.version };
  }
  if (logins.length > 0) {
    const auths = Object.fromEntries(Arr.map(logins, ({ key, auth }) => [key, { auth }]));
    secrets["ALLOCO_DOCKER_AUTH"] = {
      secret: Redacted.make(canonicalJson({ auths })),
      version: "registry-auth",
    };
  }
  return {
    kind: "buildkit",
    image,
    entrypoint: ["/bin/sh", "-c"],
    command: [
      buildkit,
      "buildkit",
      ...Arr.flatMap(job.args, (arg) =>
        "plain" in arg
          ? ["--opt", `build-arg:${arg.name}=${arg.plain}`]
          : ["--secret", `id=${arg.name},env=${secretEnv(arg.name)}`],
      ),
    ],
    env: {
      ...secrets,
      ...BASE_ENV,
      BUILDKITD_FLAGS: `--root ${SCRATCH}/${CACHE_MOUNTPOINT}`,
      ALLOCO_KEEP_MB: String(Math.floor(keptBytesOf(limits.diskBytes) / 1_000_000)),
      ALLOCO_BUILD: job.buildId,
      ALLOCO_TAG: imageTag(job.buildId),
      ALLOCO_CONTEXT: contextPath(job.context),
      ALLOCO_DOCKERFILE: job.dockerfile,
      ...(job.dockerfileContent === null
        ? {}
        : { ALLOCO_DOCKERFILE_CONTENT: job.dockerfileContent }),
    },
    user: BUILDER_USER,
    userNamespaces: true,
    mounts: [
      { type: "folder", source: job.scratch, target: SCRATCH },
      { type: "folder", source: job.cache, target: `${SCRATCH}/${CACHE_MOUNTPOINT}` },
      { type: "folder", source: job.pipe, target: "/out", readOnly: true },
    ],
    tmpfs: [STATE_TMPFS],
    network: { mode: "bridge", network: job.network },
    limits: {
      cpuMillis: limits.cpuMillis,
      memoryBytes: limits.memoryBytes,
      pidsLimit: BUILD_PIDS_LIMIT,
    },
    deadlineMs: Duration.toMillis(Duration.minutes(limits.timeoutMinutes)),
    alsoSecret: Arr.flatMap(logins, ({ password, auth }) => [password, Redacted.make(auth)]),
  };
};

/** Looks for the step's builder until it started, as a log ends until its container has. */
const startedBuilder = (engine: EngineShape, context: StepDefinitions.StepContext) =>
  engine.listContainers(stepLabels(context.operationId, context.stepIdx)).pipe(
    Effect.map(
      (found) => found.find(({ state }) => state !== "created" && state !== "unknown")?.id,
    ),
    Effect.tap((found) => (found === undefined ? Effect.sleep(FOLLOW_EVERY) : Effect.void)),
    Effect.withTracerEnabled(false),
    Loops.repeat({
      until: (found: ContainerId | undefined): found is ContainerId => found !== undefined,
    }),
  );

/** What `harvested` has past the longest end of `delivered` that it starts with. */
const missed = (harvested: string, delivered: string) => {
  let at = Math.max(0, delivered.length - harvested.length);
  while (!harvested.startsWith(delivered.slice(at))) at += 1;
  return harvested.slice(delivered.length - at);
};

const ended = (lines: ReadonlyArray<string>) => Arr.join(Arr.map(lines, Str.concat("\n")), "");

type OnLines = (lines: ReadonlyArray<Masking.MaskedText>) => Effect.Effect<void>;

/** Runs or resumes the step's builder, handing its lines to `onLines` as they come. */
export const runOn = (engine: EngineShape, image: string) =>
  Effect.fn("BuildKit.run")(function* (
    context: StepDefinitions.StepContext,
    job: BuildJob,
    onLines: OnLines,
  ) {
    const request = buildRequest(job, image);
    // Lines lose their terminal codes, which can join the parts of a secret.
    const mask = Masking.make(Policy.secretsOf(request)).text;
    let delivered = "";
    const deliver = Effect.fnUntraced(function* (lines: ReadonlyArray<string>) {
      if (lines.length === 0) return;
      delivered = (delivered + ended(lines)).slice(-HARVESTED);
      yield* onLines(Arr.map(lines, mask));
    });
    const follow = Effect.gen(function* () {
      const builder = yield* startedBuilder(engine, context);
      const framer = Lines.framer();
      yield* engine
        .logs(builder, { follow: true })
        .pipe(Loops.each(({ chunk }) => deliver(framer.push(chunk))));
      yield* deliver(framer.flush());
    });
    const ran = yield* context
      .runWorker(request)
      .pipe(Effect.result, Attached.alongside(Effect.ignore(follow)));
    const from = Result.merge(ran);
    if ("logs" in from) {
      const framer = Lines.framer();
      const harvested = [...framer.push(new TextEncoder().encode(from.logs)), ...framer.flush()];
      const rest = missed(ended(harvested), delivered);
      yield* deliver(Arr.filter(Str.split(rest, "\n"), Str.isNonEmpty));
    }
    yield* Effect.fromResult(ran);
  });

export interface Probe {
  readonly usable: boolean;
  readonly detail: string;
}

interface Shape {
  /** Starts rootless BuildKit in a container of its own to see whether it can run here. */
  readonly probe: Effect.Effect<Probe, EngineFailure>;
  readonly latest: Effect.Effect<Option.Option<Probe>>;
  readonly run: ReturnType<typeof runOn>;
}

export class BuildKit extends Context.Service<BuildKit, Shape>()("alloco/builds/BuildKit") {}

/** The latest answer, or a first one. */
export const usable = Effect.fnUntraced(function* (buildKit: BuildKit["Service"]) {
  const latest = yield* buildKit.latest;
  if (Option.isNone(latest)) yield* Effect.ignore(buildKit.probe);
});

export interface Options {
  /** Pinned rootless BuildKit image; builds are disabled when omitted. */
  readonly builderImage: string | undefined;
}

const unusable = (detail: string): Probe => ({ usable: false, detail });

const probeOn = Effect.fn("BuildKit.probeOn")(function* (engine: EngineShape, image: string) {
  const name = objectName(engine.installation, "builder-probe");
  const stale = yield* engine.listContainers({ [Label.kind]: "builder" });
  for (const container of Arr.filter(stale, (found) => found.name === name)) {
    yield* engine.removeContainer(container.id, { force: true });
  }
  yield* engine
    .inspectImage(image)
    .pipe(Effect.catchTags({ EngineNotFound: () => engine.pullImage(image) }));
  const id = yield* Effect.acquireRelease(
    engine.createContainer({
      name,
      kind: "builder",
      image,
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
    }),
    (created) => Effect.ignore(engine.removeContainer(created, { force: true })),
  );
  yield* engine.startContainer(id);
  const exited = yield* engine.waitContainer(id).pipe(Effect.timeoutOption(PROBE_TIMEOUT));
  if (Option.isNone(exited)) return unusable("The builder probe did not finish within 60 s.");
  if (exited.value.exitCode === 0) {
    return { usable: true, detail: "Rootless BuildKit starts in its hardened builder container." };
  }
  const logs = yield* engine.logs(id).pipe(
    Stream.map((output) => output.chunk),
    Stream.decodeText,
    Stream.mkString,
  );
  const said = Arr.join(tailOf(logs), "\n");
  return unusable(`The builder probe exited ${exited.value.exitCode}: ${said}`);
}, Effect.scoped);

const make = Effect.fn("BuildKit.make")(function* ({ builderImage: image }: Options) {
  const engine = yield* Engine;
  const latest = yield* Ref.make(Option.none<Probe>());
  const probing = yield* Lease.mutex(LockOrder.Locks.buildProbe);
  const probed =
    image === undefined
      ? Effect.succeed(unusable("No builder image is configured: set ALLOCO_BUILDER_IMAGE."))
      : probeOn(engine, image).pipe(
          Effect.catchIf(
            (error) => error._tag !== "EngineOffline",
            (error) => Effect.succeed(unusable(error.message)),
          ),
        );
  return BuildKit.of({
    probe: probing.use(() => Effect.tap(probed, (found) => Ref.set(latest, Option.some(found)))),
    latest: Ref.get(latest),
    // Without an image the probe already refused the build.
    run: runOn(engine, image ?? ""),
  });
});

export const layer = (options: Options) => Layer.effect(BuildKit, make(options));
