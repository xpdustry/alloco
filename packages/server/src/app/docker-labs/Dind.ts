/**
 * Entrypoint for `pnpm test:root`, `pnpm test:docker` and `pnpm test:recipes`.
 * Runs suites inside privileged `docker/test.Dockerfile` containers (or directly via `--host`).
 * Streams the checkout as a tar archive (never a bind mount) into a shared read-only workspace
 * volume; prebuilds/pulls shared images once on the host and loads them into each lab engine.
 */
import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import {
  buildCheckoutImage,
  CHECKOUT_IMAGES,
  type CheckoutImage,
  checkoutRoot,
  LAB_DEFAULTS,
  LAB_IMAGES,
  labImageTag,
  UPSTREAM_IMAGES,
} from "./CheckoutImages.ts";
import {
  countsOf,
  type Ended,
  type Job,
  LAB_SUFFIX,
  type Options,
  parse,
  plan,
  privilegedOf,
  progressOf,
  seconds,
  type Suite,
  table,
  telemetryOf,
  usage,
  vitestArgs,
} from "./DindPlan.ts";

const IMAGE = "alloco-test-dind";
const PREFIX = "alloco-test-dind";
const PREBUILT_AT = "/prebuilt";
const prebuiltOf = (suite: Suite) => `${PREFIX}-images-${suite}`;

const bytes = (text: string) => Stream.make(new TextEncoder().encode(text));
const quiet = { stdout: "ignore", stderr: "inherit" } as const;
const silent = { stdout: "ignore", stderr: "ignore" } as const;

const nameOf = (job: Job) => `${PREFIX}-${job.id}`;
const engineOf = (job: Job) => `${PREFIX}-docker-${job.id}`;
const workspaceOf = (suite: Suite, throwaway: boolean) =>
  `${PREFIX}-pnpm-${suite}${throwaway ? "-run" : ""}`;

const docker = (
  args: ReadonlyArray<string>,
  output: { readonly stdout: "ignore"; readonly stderr: "inherit" | "ignore" } = quiet,
) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    spawner.exitCode(ChildProcess.make("docker", args, output)),
  );

const engineAnswers = Effect.map(docker(["info"], silent), (code) => code === 0);

const removeCache = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const listed = yield* spawner.lines(
    ChildProcess.make("docker", ["volume", "ls", "--quiet", "--filter", `name=^${PREFIX}-`]),
  );
  const volumes = Arr.filter(
    listed,
    (volume) => !volume.startsWith(`${PREFIX}-images`) && Str.isNonEmpty(volume),
  );
  if (volumes.length === 0) return;
  yield* Console.log(`removing ${Arr.join(volumes, ", ")}`);
  yield* docker(["volume", "rm", "--force", ...volumes]);
});

// Built without a context: docker/test.Dockerfile inlines everything it needs.
const buildImage = Effect.fn("Dind.buildImage")(function* (checkout: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Console.log(`building ${IMAGE} from docker/test.Dockerfile`);
  const dockerfile = yield* fs.readFileString(path.join(checkout, "docker", "test.Dockerfile"));
  return yield* spawner.exitCode(
    ChildProcess.make("docker", ["build", "--quiet", "--tag", IMAGE, "-"], {
      ...quiet,
      stdin: bytes(dockerfile),
    }),
  );
});

class PrebuildFailed extends Schema.TaggedError<PrebuildFailed>()("PrebuildFailed", {
  image: Schema.String,
  code: Schema.Int,
}) {
  override get message() {
    return `preparing ${this.image} on the host exited ${this.code}`;
  }
}

const succeeded = (image: string) => (code: number) =>
  code === 0 ? Effect.void : PrebuildFailed.make({ image, code });

const present = (ref: string) =>
  Effect.map(docker(["image", "inspect", ref], silent), (code) => code === 0);

const pulled = Effect.fn("Dind.pulled")(function* (ref: string) {
  if (yield* present(ref)) return;
  yield* Effect.flatMap(docker(["pull", "--quiet", ref]), succeeded(ref));
});

const labBuilt = Effect.fn("Dind.labBuilt")(function* (tag: string, dockerfile: string) {
  if (yield* present(tag)) return;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make(
      "docker",
      [
        "build",
        "--quiet",
        "--provenance=false",
        "--build-arg",
        "SOURCE_DATE_EPOCH=0",
        "--tag",
        tag,
        "-",
      ],
      {
        ...quiet,
        stdin: bytes(dockerfile),
      },
    ),
  );
  yield* succeeded(tag)(code);
});

/** Uses an env-supplied image override if set; otherwise always rebuilds from the current checkout. */
const checkoutImage = Effect.fn("Dind.checkoutImage")(function* (
  image: CheckoutImage,
  checkout: string,
) {
  const given = yield* Config.option(Config.NonEmptyString(image.variable));
  if (Option.isNone(given)) {
    yield* buildCheckoutImage(image, checkout);
    return { variable: image.variable, tag: image.tag };
  }
  if (!(yield* present(given.value))) {
    return yield* PrebuildFailed.make({ image: `${image.variable}=${given.value}`, code: 1 });
  }
  // Retag under the stable transfer tag so image IDs or digest refs survive docker save/load
  // across classic and containerd image stores.
  if (given.value !== image.tag) {
    const code = yield* docker(["tag", given.value, image.tag]);
    yield* succeeded(`${image.variable}=${given.value}`)(code);
  }
  return { variable: image.variable, tag: image.tag };
});

/** Builds/pulls shared images once on the host and saves them with a `tag id` manifest for `alloco-test`. */
const prebuild = Effect.fn("Dind.prebuild")(function* (suite: Suite, checkout: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const volume = prebuiltOf(suite);
  const recipes = suite === "recipes";
  const checkoutTargets = recipes
    ? [CHECKOUT_IMAGES.worker]
    : [CHECKOUT_IMAGES.worker, CHECKOUT_IMAGES.gateway];
  const labTargets = recipes
    ? Arr.filter(LAB_IMAGES, (image) => image.name === "alloco-lab/probe")
    : LAB_IMAGES;
  const upstreamTargets = recipes ? [LAB_DEFAULTS.caddy] : UPSTREAM_IMAGES;
  const labImages = Arr.map(labTargets, (image) => ({
    tag: labImageTag(image.name, image.dockerfile),
    dockerfile: image.dockerfile,
  }));
  yield* Console.log(
    `preparing ${recipes ? "alloco's image" : "alloco's and the gateway's images"}, ${Arr.join(
      [...Arr.map(labImages, (image) => image.tag), ...upstreamTargets],
      ", ",
    )}`,
  );
  const [checkoutImages] = yield* Effect.all(
    [
      Effect.forEach(checkoutTargets, (image) => checkoutImage(image, checkout), {
        concurrency: "unbounded",
      }),
      Effect.forEach(labImages, (image) => labBuilt(image.tag, image.dockerfile), {
        concurrency: "unbounded",
        discard: true,
      }),
      Effect.forEach(upstreamTargets, pulled, { concurrency: "unbounded", discard: true }),
    ],
    { concurrency: "unbounded" },
  );
  const tags = [
    ...Arr.map(checkoutImages, (image) => image.tag),
    ...Arr.map(labImages, (image) => image.tag),
    ...upstreamTargets,
  ];
  const ids = yield* spawner.lines(
    ChildProcess.make("docker", ["image", "inspect", "--format", "{{.Id}}", ...tags]),
  );
  const manifest = Arr.join(
    Arr.map(tags, (tag, i) => `${tag} ${ids[i] ?? ""}`),
    "\n",
  );
  yield* docker(["volume", "rm", "--force", volume], silent);
  yield* Effect.addFinalizer(() =>
    Effect.ignore(docker(["volume", "rm", "--force", volume], silent)),
  );
  const code = yield* Effect.scoped(
    Effect.gen(function* () {
      const save = yield* spawner.spawn(
        ChildProcess.make("docker", ["save", ...tags], { stderr: "inherit" }),
      );
      const store = yield* spawner.spawn(
        ChildProcess.make(
          "docker",
          [
            "run",
            "--rm",
            "--init",
            "--interactive",
            "--volume",
            `${volume}:${PREBUILT_AT}`,
            "--env",
            `ALLOCO_PREBUILT=${manifest}`,
            "--entrypoint",
            "sh",
            IMAGE,
            "-c",
            `printf '%s\\n' "$ALLOCO_PREBUILT" > ${PREBUILT_AT}/manifest.txt && cat > ${PREBUILT_AT}/images.tar`,
          ],
          { ...quiet, stdin: save.stdout },
        ),
      );
      const [saveCode, storeCode] = yield* Effect.all([save.exitCode, store.exitCode], {
        concurrency: "unbounded",
      });
      return saveCode !== 0 ? saveCode : storeCode;
    }),
  );
  yield* succeeded(volume)(code);
  return { volume, env: Arr.map(checkoutImages, (image) => `${image.variable}=${image.tag}`) };
});

const checkoutFiles = Effect.fn("Dind.checkoutFiles")(function* (checkout: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listed = yield* spawner.string(
    ChildProcess.make("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: checkout,
    }),
  );
  // Tracked files deleted in the working tree are listed too: tar would refuse them.
  return yield* Effect.filter(Arr.filter(Str.split(listed, "\0"), Str.isNonEmpty), (file) =>
    fs.exists(path.join(checkout, file)),
  );
});

const checkoutTar = Effect.fn("Dind.checkoutTar")(function* (
  checkout: string,
  files: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const tar = ChildProcess.make("tar", ["-c", "-f", "-", "--null", "-T", "-"], {
    cwd: checkout,
    // macOS tar would add an AppleDouble `._` file per extended attribute.
    env: { COPYFILE_DISABLE: "1" },
    extendEnv: true,
    stdin: bytes(`${Arr.join(files, "\0")}\0`),
    stderr: "inherit",
  });
  return yield* Effect.scoped(
    Effect.flatMap(spawner.spawn(tar), (handle) => Stream.mkUint8Array(handle.stdout)),
  );
});

// Matches vitest.docker.config.ts's include pattern.
const labFilesOf = (files: ReadonlyArray<string>) =>
  Arr.sort(
    Arr.filter(
      files,
      (file) => file.startsWith("packages/server/src/") && file.endsWith(LAB_SUFFIX),
    ),
    Str.Order,
  );

interface Run {
  readonly options: Options;
  readonly workspace: string;
  readonly prebuilt: { readonly volume: string; readonly env: ReadonlyArray<string> } | undefined;
  /** Single-container run: stream raw output instead of prefixed progress lines. */
  readonly alone: boolean;
}

const argsOf = (job: Job, run: Run) => {
  const engine = job.suite !== "root";
  const dataRoot = run.options.throwaway ? "/var/lib/docker" : `${engineOf(job)}:/var/lib/docker`;
  const loads = engine && run.prebuilt !== undefined;
  // `/tmp` and `/srv` off the container's overlay root: `chattr`, ACLs and bind sources need a
  // real filesystem.
  const volumes = [
    `${run.workspace}:/cache:ro`,
    ...(engine ? [dataRoot] : []),
    "/tmp",
    "/srv",
    ...(loads && run.prebuilt !== undefined ? [`${run.prebuilt.volume}:${PREBUILT_AT}:ro`] : []),
  ];
  const env = loads && run.prebuilt !== undefined ? run.prebuilt.env : [];
  return [
    "run",
    "--rm",
    "--init",
    "--privileged",
    "--name",
    nameOf(job),
    // TestStore keeps its SQLite files in /dev/shm, 64 MiB by default, a store per Vitest worker.
    "--shm-size",
    "4g",
    ...Arr.flatMap(volumes, (volume) => ["--volume", volume]),
    ...Arr.flatMap(env, (pair) => ["--env", pair]),
    // Passed on by name, and only when set: a lab run must use the backend it was asked for.
    ...(engine ? ["--env", "ALLOCO_LAB_BACKEND"] : []),
    IMAGE,
    job.suite,
    "--",
    ...job.filters,
  ];
};

const runJob = Effect.fn("Dind.runJob")(function* (job: Job, run: Run) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const label = `[${job.id}] `;
  const lines: Array<string> = [];
  const say = (line: string) => {
    lines.push(line);
    if (run.alone) return Console.log(line);
    const progress = progressOf(line);
    return progress === undefined ? Effect.void : Console.log(`${label}${progress}`);
  };
  yield* docker(["rm", "--force", "--volumes", nameOf(job)], silent);
  const started = yield* Clock.currentTimeMillis;
  const code = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make("docker", argsOf(job, run)));
      yield* handle.all.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(say));
      return yield* handle.exitCode;
    }),
  ).pipe(
    Effect.ensuring(Effect.ignore(docker(["rm", "--force", "--volumes", nameOf(job)], silent))),
  );
  const ms = (yield* Clock.currentTimeMillis) - started;
  if (!run.alone)
    yield* Console.log(`${label}${code === 0 ? "passed" : `exit ${code}`} after ${seconds(ms)}`);
  const ended: Ended = {
    job,
    code,
    ms,
    counts: countsOf(lines),
    telemetry: telemetryOf(lines),
  };
  return { ended, lines };
});

const prepare = Effect.fn("Dind.prepare")(function* (
  suite: Suite,
  workspace: string,
  tarball: Uint8Array,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const name = `${PREFIX}-prepare-${suite}`;
  yield* docker(["rm", "--force", "--volumes", name], silent);
  const lines: Array<string> = [];
  const code = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "docker",
          [
            "run",
            "--rm",
            "--init",
            "--interactive",
            "--name",
            name,
            "--volume",
            `${workspace}:/cache`,
            IMAGE,
            "--prepare",
          ],
          { stdin: Stream.make(tarball) },
        ),
      );
      yield* handle.all.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => Effect.sync(() => lines.push(line))),
      );
      return yield* handle.exitCode;
    }),
  ).pipe(Effect.ensuring(Effect.ignore(docker(["rm", "--force", "--volumes", name], silent))));
  if (code !== 0) yield* Console.error(Arr.join(lines, "\n"));
  return code;
});

const describe = (job: Job) =>
  `${job.id}: ${job.suite}${job.files > 0 ? `, ${job.files} lab files (~${job.weight}s)` : ""}`;

const runHost = Effect.fn("Dind.runHost")(function* (options: Options, checkout: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.exitCode(
    ChildProcess.make("pnpm", ["exec", ...vitestArgs(options.suite, options.filters)], {
      cwd: checkout,
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
});

const runContainers = Effect.fn("Dind.runContainers")(function* (
  options: Options,
  checkout: string,
) {
  if (!(yield* engineAnswers)) {
    yield* Console.error(
      `Docker is not reachable: test:${options.suite} runs in a container (pass --host to run directly)`,
    );
    return 1;
  }
  const began = yield* Clock.currentTimeMillis;
  const files = yield* checkoutFiles(checkout);
  const labs = options.suite === "docker" ? labFilesOf(files) : [];
  const jobs = plan(options, labs, NodeOS.availableParallelism());
  if (options.clean) yield* removeCache;
  const built = yield* buildImage(checkout);
  if (built !== 0) return built;
  const prebuilt = options.suite !== "root" ? yield* prebuild(options.suite, checkout) : undefined;
  const imaged = yield* Clock.currentTimeMillis;
  const workspace = workspaceOf(options.suite, options.throwaway);
  if (options.throwaway) {
    yield* docker(["volume", "rm", "--force", workspace], silent);
    yield* Effect.addFinalizer(() =>
      Effect.ignore(docker(["volume", "rm", "--force", workspace], silent)),
    );
  }
  yield* Console.log(`images ready in ${seconds(imaged - began)}; installing the checkout once`);
  const tarball = yield* checkoutTar(checkout, files);
  const prepared = yield* prepare(options.suite, workspace, tarball);
  if (prepared !== 0) return prepared;
  const ready = yield* Clock.currentTimeMillis;
  const noun = options.suite === "root" ? "container" : jobs.length === 1 ? "engine" : "engines";
  yield* Console.log(
    `installed in ${seconds(ready - imaged)}; running ${jobs.length} ${noun}:\n${Arr.join(
      Arr.map(jobs, (job) => `  ${describe(job)}`),
      "\n",
    )}`,
  );
  const run: Run = { options, workspace, prebuilt, alone: jobs.length === 1 };
  const results = yield* Effect.forEach(jobs, (job) => runJob(job, run), {
    concurrency: "unbounded",
  });
  const failed = Arr.filter(results, ({ ended }) => ended.code !== 0);
  if (!run.alone) {
    for (const { ended, lines } of failed) {
      yield* Console.log(
        `\n===== ${nameOf(ended.job)}: exit ${ended.code} =====\n${Arr.join(lines, "\n")}`,
      );
    }
  }
  const rows = options.suite === "root" ? privilegedOf(results[0]?.lines ?? []) : undefined;
  const total = (yield* Clock.currentTimeMillis) - began;
  yield* Console.log(
    `\n${table(Arr.map(results, ({ ended }) => ended))}\n${
      rows === undefined ? "" : `root rows: ${rows}\n`
    }total ${seconds(total)} (images ${seconds(imaged - began)}, install ${seconds(ready - imaged)})`,
  );
  return Arr.findFirst(failed, () => true).pipe((first) =>
    first._tag === "Some" ? first.value.ended.code : 0,
  );
});

const main = Effect.gen(function* () {
  const argv = process.argv.slice(2);
  const options = parse(argv);
  if (typeof options === "string") {
    const suite = argv[0] === "root" || argv[0] === "recipes" ? argv[0] : "docker";
    yield* Console.error(`${options}\n\n${usage(suite)}`);
    return 2;
  }
  if (options.help) {
    yield* Console.log(usage(options.suite));
    return 0;
  }
  const checkout = yield* checkoutRoot;
  return options.host ? yield* runHost(options, checkout) : yield* runContainers(options, checkout);
});

NodeRuntime.runMain(
  main.pipe(
    Effect.scoped,
    Effect.flatMap((code) =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
    Effect.provide(NodeServices.layer),
  ),
);
