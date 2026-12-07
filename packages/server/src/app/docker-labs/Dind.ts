/**
 * `pnpm test:integration`: runs `pnpm test:root`, `test:docker` and `test:canary` wherever Docker
 * runs, in a privileged container with its own Docker daemon (`docker/test.Dockerfile`), so the
 * labs' ports 80 and 443, engine and mounts are the container's. The checkout goes in as
 * a tar stream of what Git tracks or would track, never a bind mount, so nothing is written to the
 * host's working tree or `node_modules`. The inner engine's data root and pnpm's store stay in
 * named volumes between runs.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

const IMAGE = "alloco-test-dind";
const CONTAINER = "alloco-test-dind";
/** The inner engine's data root (images, BuildKit's cache), then pnpm's store and the checkout. */
const VOLUMES = ["alloco-test-dind-docker", "alloco-test-dind-cache"] as const;

const USAGE = `pnpm test:integration [--root] [--docker] [--canary] [--all] [--clean] [--no-cache] [-- FILTER...]

  --root      pnpm test:root: the unit suite as root, every root row
  --docker    pnpm test:docker: the real-Docker labs, FILTERs picking their files
  --canary    pnpm test:canary: the shipped recipes against their upstreams, FILTERs picking files
  --all       --root and --docker (the default; --docker alone when FILTERs are given)
  --clean     remove the cached engine data and pnpm store first
  --no-cache  use throwaway volumes for this run, leaving the cache as it is`;

const SUITES = ["root", "docker", "canary"] as const;
type Suite = (typeof SUITES)[number];
/** What no flag and `--all` run: the canary reaches the internet, so only when named. */
const DEFAULT_SUITES: ReadonlyArray<Suite> = ["root", "docker"];

interface Options {
  readonly suites: ReadonlyArray<Suite>;
  readonly filters: ReadonlyArray<string>;
  readonly clean: boolean;
  readonly throwaway: boolean;
  readonly help: boolean;
}

const FLAGS = ["--root", "--docker", "--canary", "--all", "--clean", "--no-cache", "-h", "--help"];
const isFlag = (arg: string) => arg.startsWith("-");

/** Flags come before a `--`; filters on either side of it. */
const split = (args: ReadonlyArray<string>) => {
  const dash = args.indexOf("--");
  const before = dash === -1 ? args : args.slice(0, dash);
  const after = dash === -1 ? [] : args.slice(dash + 1);
  return {
    flags: Arr.filter(before, isFlag),
    filters: [...Arr.filter(before, (arg) => !isFlag(arg)), ...after],
  };
};

/** The suites `flags` name; root and docker without one, `docker` alone when there are filters. */
const suitesOf = (
  flags: ReadonlyArray<string>,
  filters: ReadonlyArray<string>,
): ReadonlyArray<Suite> | string => {
  const all = flags.includes("--all");
  const named = Arr.filter(
    SUITES,
    (suite) => (all && DEFAULT_SUITES.includes(suite)) || flags.includes(`--${suite}`),
  );
  if (named.includes("root") && filters.length > 0) {
    return "filters pick lab files, and test:root runs every root row: drop --root and --all";
  }
  if (named.length > 0) return named;
  return filters.length > 0 ? ["docker"] : DEFAULT_SUITES;
};

/** The options `args` name, or why they name none. */
const parse = (args: ReadonlyArray<string>): Options | string => {
  const { flags, filters } = split(args);
  const unknown = Arr.findFirst(flags, (flag) => !FLAGS.includes(flag));
  if (Option.isSome(unknown)) return `unknown flag ${unknown.value}`;
  const suites = suitesOf(flags, filters);
  if (typeof suites === "string") return suites;
  return {
    suites,
    filters,
    clean: flags.includes("--clean"),
    throwaway: flags.includes("--no-cache"),
    help: flags.some((flag) => flag === "-h" || flag === "--help"),
  };
};

const bytes = (text: string) => Stream.make(new TextEncoder().encode(text));
const quiet = { stdout: "ignore", stderr: "inherit" } as const;

const engineAnswers = Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
  spawner.exitCode(ChildProcess.make("docker", ["info"], { stdout: "ignore", stderr: "ignore" })),
).pipe(Effect.map((code) => code === 0));

const removeCache = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* Console.log(`removing ${Arr.join(VOLUMES, " and ")}`);
  yield* spawner.exitCode(
    ChildProcess.make("docker", ["volume", "rm", "--force", ...VOLUMES], quiet),
  );
});

/** `docker/test.Dockerfile`, built without a context: it inlines everything it needs. */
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

/** What Git tracks or would track in `checkout`, as it is in the working tree. */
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

/** The checkout streamed into the integration container, which runs the suites: its exit code. */
const runSuites = Effect.fn("Dind.runSuites")(function* (
  options: Options,
  checkout: string,
  files: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cached = options.throwaway
    ? ["/var/lib/docker", "/cache"]
    : [`${VOLUMES[0]}:/var/lib/docker`, `${VOLUMES[1]}:/cache`];
  // `/tmp` and `/srv` off the container's overlay root: `chattr`, ACLs and bind sources need a
  // real filesystem.
  const volumes = Arr.flatMap([...cached, "/tmp", "/srv"], (volume) => ["--volume", volume]);
  yield* Console.log(`running ${Arr.join(options.suites, " then ")} in ${CONTAINER}`);
  const tar = ChildProcess.make("tar", ["-c", "-f", "-", "--null", "-T", "-"], {
    cwd: checkout,
    // macOS tar would add an AppleDouble `._` file per extended attribute.
    env: { COPYFILE_DISABLE: "1" },
    extendEnv: true,
    stdin: bytes(`${Arr.join(files, "\0")}\0`),
    stderr: "inherit",
  });
  const run = ChildProcess.make(
    "docker",
    [
      "run",
      "--rm",
      "--interactive",
      "--init",
      "--privileged",
      "--name",
      CONTAINER,
      // TestStore keeps its SQLite files in /dev/shm, 64 MiB by default.
      "--shm-size",
      "2g",
      ...volumes,
      IMAGE,
      ...Arr.map(options.suites, (suite) => `--${suite}`),
      "--",
      ...options.filters,
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  return yield* spawner.exitCode(tar.pipe(ChildProcess.pipeTo(run)));
});

const main = Effect.gen(function* () {
  const options = parse(process.argv.slice(2));
  if (typeof options === "string") {
    yield* Console.error(`${options}\n\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    yield* Console.log(USAGE);
    return 0;
  }
  if (!(yield* engineAnswers)) {
    yield* Console.error("Docker is not reachable: test:integration runs a privileged container");
    return 1;
  }
  const path = yield* Path.Path;
  const checkout = path.resolve(import.meta.dirname, "../../../../..");
  if (options.clean) yield* removeCache;
  const built = yield* buildImage(checkout);
  if (built !== 0) return built;
  const files = yield* checkoutFiles(checkout);
  return yield* runSuites(options, checkout, files);
});

NodeRuntime.runMain(
  main.pipe(
    Effect.flatMap((code) =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
    Effect.provide(NodeServices.layer),
  ),
);
