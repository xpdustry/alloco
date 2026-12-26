import * as ConsoleBroker from "@alloco/runtime/console/ConsoleBroker.ts";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import { CliError, CliOutput, Command } from "effect/cli";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import * as RecipeCommand from "./RecipeCommand.ts";
import * as Runner from "./Runner.ts";

const INSTALLER = "alloco/alloco:test";
const RUNTIME = "eclipse-temurin:21-jre";

const PAPER = `
slug: paper
name: Paper
runtime:
  image: ${RUNTIME}
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -jar, server.jar, nogui]
  workingDir: /data
  console: true
volumes:
  - { name: data, target: /data }
variables:
  MC_VERSION: { required: true }
  RCON_PASSWORD: { secret: true }
readiness:
  doneLine: "For help, type"
lifecycle:
  save: { command: save-all flush, doneLine: Saved the game }
  stop: [stop]
install:
  - name: Download
    shell: { script: 'curl -fsSL -o server.jar "https://example.invalid/$MC_VERSION"' }
  - name: EULA
    shell: { image: runtime, script: echo eula=true > eula.txt }
`;

interface Invocation {
  readonly code: number;
  /** What the run was handed, when the flags parsed. */
  readonly args: Runner.RecipeTestArgs | undefined;
  readonly errors: ReadonlyArray<string>;
  readonly help: boolean;
}

const invoke = Effect.fn("invoke")(function* (
  argv: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  let args: Runner.RecipeTestArgs | undefined;
  const errors: Array<string> = [];
  let help = false;
  const presenter: CliOutput.Presenter = {
    present: (event) =>
      Effect.sync(() => {
        if (event._tag === "InvalidInvocation") {
          errors.push(...Arr.map(event.errors, (error) => error.message));
        } else if (event._tag === "Help") {
          help = true;
        }
      }),
  };
  const recipe = Command.make("alloco recipe").pipe(
    Command.withSubcommands([
      RecipeCommand.testCommand((parsed) =>
        Effect.sync(() => {
          args = parsed;
        }),
      ),
    ]),
  );
  const code = yield* Command.runWith(recipe, { version: "test" })(argv).pipe(
    Effect.as(Runner.EXIT.passed),
    Effect.catchIf(CliError.isCliError, () => Effect.succeed(Runner.EXIT.invalid)),
    Effect.provide([
      BunServices.layer,
      CliOutput.layerPresenter(presenter),
      ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
    ]),
  );
  const invocation: Invocation = { code, args, errors, help };
  return invocation;
});

const IMAGE = { ALLOCO_IMAGE: "alloco:1" };

const refusal = Effect.fn("refusal")(function* (
  argv: ReadonlyArray<string>,
  env: Record<string, string> = IMAGE,
) {
  const invocation = yield* invoke(argv, env);
  assert.strictEqual(invocation.code, Runner.EXIT.invalid);
  assert.isUndefined(invocation.args);
  return Arr.join(invocation.errors, "\n");
});

describe("recipes/cli/RecipeCommand", () => {
  it.effect("parses every flag, in both spellings", () =>
    Effect.gen(function* () {
      const invocation = yield* invoke(
        [
          "test",
          "/work/paper.yaml",
          "--set",
          "MC_VERSION=1.21.4",
          "--set=MOTD=a=b c",
          "--set",
          "database__client=mysql",
          "--set",
          "RCON_PASSWORD",
          "--start",
          "--out",
          "/work/out",
          "--keep",
          "--image=alloco/alloco:1",
          "--socket",
          "/run/containerd/containerd.sock",
        ],
        { RCON_PASSWORD: "from=the env" },
      );
      assert.strictEqual(invocation.code, Runner.EXIT.passed);
      assert.deepStrictEqual(invocation.args, {
        recipePath: "/work/paper.yaml",
        sets: {
          MC_VERSION: "1.21.4",
          MOTD: "a=b c",
          database__client: "mysql",
          RCON_PASSWORD: "from=the env",
        },
        typed: ["MC_VERSION", "MOTD", "database__client"],
        start: true,
        out: "/work/out",
        keep: true,
        image: "alloco/alloco:1",
        socket: "/run/containerd/containerd.sock",
      });
    }),
  );

  it.effect("falls back to the environment's alloco image", () =>
    Effect.gen(function* () {
      const defaults = yield* invoke(["test", "r.yaml"], IMAGE);
      assert.deepStrictEqual(defaults.args, {
        recipePath: "r.yaml",
        sets: {},
        typed: [],
        start: false,
        out: undefined,
        keep: false,
        image: "alloco:1",
        socket: undefined,
      });
      const flagged = yield* invoke(["test", "r.yaml", "--image", "flag:1"], IMAGE);
      assert.strictEqual(flagged.args?.image, "flag:1");
    }),
  );

  it.effect("shows help and passes on --help or -h, without running", () =>
    Effect.gen(function* () {
      for (const argv of [["--help"], ["-h"], ["test", "--help"], ["test", "r.yaml", "-h"]]) {
        const invocation = yield* invoke(argv);
        assert.strictEqual(invocation.code, Runner.EXIT.passed, Arr.join(argv, " "));
        assert.isTrue(invocation.help);
        assert.isUndefined(invocation.args);
      }
    }),
  );

  it.effect("refuses what it cannot run with 2, saying why", () =>
    Effect.gen(function* () {
      const missingImage = /Missing required flag: --image/u;
      const cases: ReadonlyArray<
        readonly [ReadonlyArray<string>, RegExp, Record<string, string>?]
      > = [
        [[], /^$/u],
        [["build", "r.yaml"], /Unknown subcommand "build"/u],
        [["test"], /Missing required argument: recipe\.yaml/u],
        [["test", "a.yaml", "b.yaml"], /Unexpected .*"b\.yaml"/u],
        [["test", "r.yaml", "--force"], /Unrecognized flag: --force/u],
        [["test", "r.yaml", "--out"], /Missing value for flag --out/u],
        [["test", "r.yaml", "--out="], /flag --out/u],
        [["test", "r.yaml", "--set", "1st=x"], /^invalid --set: expected KEY=VALUE, or KEY/u],
        [
          ["test", "r.yaml", "--set", "GONE"],
          /^--set: that environment variable is not set or empty$/u,
        ],
        [["test", "r.yaml", "--set", "A=1", "--set", "A=2"], /^--set: a key is given twice$/u],
        [["test", "r.yaml", "--start=maybe"], /--start/u],
        [["test", "r.yaml"], missingImage, {}],
        [["test", "r.yaml"], missingImage, { ALLOCO_IMAGE: "" }],
      ];
      for (const [argv, reason, env] of cases) {
        const said = yield* refusal(argv, env);
        assert.match(said, reason, Arr.join(argv, " "));
      }
    }),
  );
});

interface Scenario {
  /** The exit code of each worker, in start order; 0 past the end. */
  readonly workerExits?: ReadonlyArray<number>;
  /** Whether the fake game answers its save command. */
  readonly confirmsSave?: boolean;
  /** Completed once the fake game reads its save command. */
  readonly saveSent?: Deferred.Deferred<void>;
  /** Workers never exit; the run is interrupted once the first one starts. */
  readonly interruptOnWorker?: boolean;
  /** What every worker and the fake game print first. */
  readonly says?: string;
}

/** The code `runCli` reports for a run it interrupted. */
const INTERRUPTED = -1;

/** What the fake game read on its console, in order. */
type Stdin = Array<string>;

/** Plays the engine's side: workers exit as told, the server prints its done lines. */
const engineSide = Effect.fn("engineSide")(function* (
  starts: Queue.Queue<ContainerId>,
  scenario: Scenario,
  stdin: Stdin,
  workerStarted: Deferred.Deferred<void>,
) {
  const control = yield* FakeEngine.FakeEngineControl;
  const engine = yield* Engine;
  const broker = yield* ConsoleBroker.ConsoleBroker;
  const exits = [...(scenario.workerExits ?? [])];
  const print = (id: ContainerId, text: string) =>
    control.writeOutput(id, { stream: "stdout", chunk: new TextEncoder().encode(`${text}\n`) });

  const game = Effect.fn("game")(function* (id: ContainerId, unitId: string) {
    const live = yield* broker.subscribe(unitId);
    yield* Effect.forkScoped(
      Stream.runForEach(live, (line) => {
        if (line.stream !== "stdin") return Effect.void;
        stdin.push(line.text);
        if (line.text !== "save-all flush") return Effect.void;
        const sent =
          scenario.saveSent === undefined
            ? Effect.void
            : Deferred.succeed(scenario.saveSent, undefined);
        return Effect.andThen(
          sent,
          scenario.confirmsSave === false ? Effect.void : print(id, "Saved the game"),
        );
      }),
    );
    if (scenario.says !== undefined) yield* print(id, scenario.says);
    yield* print(id, "Starting minecraft server");
    yield* print(id, 'Done (1.2s)! For help, type "help"');
  });

  const onStart = Effect.fn("onStart")(function* (id: ContainerId) {
    const { labels, name } = yield* engine.inspectContainer(id);
    if (labels[Label.kind] === "server") return yield* game(id, labels[Label.unit] ?? "");
    yield* Deferred.succeed(workerStarted, undefined);
    if (scenario.interruptOnWorker === true) return;
    if (name.endsWith(".out-data")) {
      const chunk = new TextEncoder().encode("tar bytes");
      yield* control.writeOutput(id, { stream: "stdout", chunk });
    }
    if (scenario.says !== undefined) yield* print(id, scenario.says);
    yield* control.exit(id, { exitCode: exits.shift() ?? 0 });
  });

  yield* Queue.take(starts).pipe(Effect.flatMap(onStart), Effect.forever, Effect.forkScoped);
});

const pinned = Effect.fn("pinned")(function* (ref: string) {
  const control = yield* FakeEngine.FakeEngineControl;
  const engine = yield* Engine;
  yield* control.addImage(ref);
  const image = yield* engine.inspectImage(ref);
  const digest = image.repoDigests[0] ?? ref;
  yield* control.addImage(digest);
  return digest;
});

interface Outcome {
  readonly code: number;
  /** The server container's environment, as the engine was asked to create it. */
  readonly serverEnv: ReadonlyArray<string>;
  readonly lines: ReadonlyArray<string>;
  readonly containers: number;
  readonly volumes: ReadonlyArray<string>;
  readonly stdin: ReadonlyArray<string>;
  readonly host: FakeHost.FakeHostControl["Service"];
}

/** Runs `recipe test` over fakes: FakeEngine and its workers, a real console ring, FakeHost. */
const runCli = Effect.fn("runCli")(function* (
  recipe: string,
  argv: Partial<Runner.RecipeTestArgs>,
  scenario: Scenario = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-recipe-cli-" });
  const recipePath = `${dir}/recipe.yaml`;
  yield* fs.writeFileString(recipePath, recipe);
  const starts = yield* Queue.unbounded<ContainerId>();
  const workers = yield* Layer.build(TestWorker.layer(starts));
  const broker = yield* Layer.build(
    ConsoleBroker.layer({ consoleDir: `${dir}/console` }).pipe(
      Layer.provide(Layer.succeedContext(workers)),
    ),
  );
  const host = yield* Layer.build(FakeHost.layer);
  const context = Context.mergeAll(workers, broker, host);
  return yield* Effect.provideContext(
    Effect.gen(function* () {
      const installer = yield* pinned(INSTALLER);
      yield* pinned(RUNTIME);
      const control = yield* FakeEngine.FakeEngineControl;
      yield* control.setImageDir(installer, "/v");
      const hostControl = yield* FakeHost.FakeHostControl;
      yield* hostControl.addDirectory("/work");
      const stdin: Stdin = [];
      const workerStarted = yield* Deferred.make<void>();
      yield* engineSide(starts, scenario, stdin, workerStarted);
      const lines: Array<string> = [];
      const reporter: Runner.Reporter = {
        line: (text) =>
          Effect.sync(() => {
            lines.push(text);
          }),
      };
      const running = yield* Effect.forkChild(
        Runner.run(
          {
            recipePath,
            sets: {},
            typed: [],
            start: false,
            out: undefined,
            keep: false,
            image: INSTALLER,
            socket: undefined,
            ...argv,
          },
          reporter,
        ),
      );
      let code = INTERRUPTED;
      if (scenario.interruptOnWorker === true) {
        yield* Deferred.await(workerStarted);
        yield* Fiber.interrupt(running);
      } else {
        code = yield* Fiber.join(running);
      }
      const engine = yield* Engine;
      const containers = (yield* engine.listContainers()).length;
      const left = yield* engine.listVolumes();
      const volumes = Arr.map(left, (volume) => volume.name);
      const made = yield* control.created;
      const server = made.find(({ resolved }) => resolved.labels[Label.kind] === "server");
      const serverEnv = server === undefined ? [] : envLines(server.resolved.process);
      const outcome: Outcome = {
        code,
        serverEnv,
        lines,
        containers,
        volumes,
        stdin,
        host: hostControl,
      };
      return outcome;
    }),
    context,
  );
});

const has = (lines: ReadonlyArray<string>, pattern: RegExp) =>
  Arr.some(lines, (line) => pattern.test(line));

layer(Layer.mergeAll(BunFileSystem.layer, BunPath.layer), { buildPerTest: true })(
  "recipes/cli/Runner",
  (it) => {
    it.effect("installs, starts until ready, saves, stops and leaves nothing behind", () =>
      Effect.gen(function* () {
        const outcome = yield* runCli(PAPER, { sets: { MC_VERSION: "1.21.4" }, start: true });
        assert.strictEqual(outcome.code, Runner.EXIT.passed, Arr.join(outcome.lines, "\n"));
        assert.isTrue(has(outcome.lines, /^ok prepare\[0\] hand-over data/u));
        assert.isTrue(has(outcome.lines, /^ok "Download" \(install step 1\)/u));
        assert.isTrue(has(outcome.lines, /^ok "EULA" \(install step 2\)/u));
        assert.isTrue(has(outcome.lines, /^ready: Done \(1\.2s\)! For help/u));
        assert.isTrue(has(outcome.lines, /^saved$/u));
        assert.isTrue(has(outcome.lines, /^stopped with exit code 143$/u));
        assert.isTrue(has(outcome.lines, /^skipped: disk quotas/u));
        assert.isTrue(has(outcome.lines, /^PASS paper$/u));
        assert.deepStrictEqual(outcome.stdin, ["save-all flush", "stop"]);
        assert.strictEqual(outcome.containers, 0);
        assert.deepStrictEqual(outcome.volumes, []);
      }),
    );

    it.effect("watches a typed console line as it does the first format's", () =>
      Effect.gen(function* () {
        const typed = PAPER.replace(
          'readiness:\n  doneLine: "For help, type"',
          'readiness: { type: console, doneLine: "For help, type" }',
        );
        const outcome = yield* runCli(typed, { sets: { MC_VERSION: "1.21.4" }, start: true });
        assert.strictEqual(outcome.code, Runner.EXIT.passed, Arr.join(outcome.lines, "\n"));
        assert.isTrue(has(outcome.lines, /^ready: Done \(1\.2s\)! For help/u));
      }),
    );

    it.effect("refuses a secret typed on the command line, without repeating it", () =>
      Effect.gen(function* () {
        const sets = { MC_VERSION: "1.21.4", RCON_PASSWORD: "hunter2abc" };
        const typed = yield* runCli(PAPER, { sets, typed: ["MC_VERSION", "RCON_PASSWORD"] });
        assert.strictEqual(typed.code, Runner.EXIT.invalid);
        const said = Arr.join(typed.lines, "\n");
        assert.include(said, "Set $RCON_PASSWORD and pass --set RCON_PASSWORD");
        assert.notInclude(said, "hunter2abc");
        const read = yield* runCli(PAPER, { sets, typed: ["MC_VERSION"] });
        assert.strictEqual(read.code, Runner.EXIT.passed, Arr.join(read.lines, "\n"));
      }),
    );

    it.effect("masks its secrets in what a step and the server print", () =>
      Effect.gen(function* () {
        const secret = "hunter2abc\nsecond-line-of-it";
        const sets = { MC_VERSION: "1.21.4", RCON_PASSWORD: secret };
        const says = `using ${secret}`;
        const failed = yield* runCli(PAPER, { sets }, { says, workerExits: [0, 1] });
        assert.strictEqual(failed.code, Runner.EXIT.failed);
        const started = yield* runCli(PAPER, { sets, start: true }, { says });
        assert.strictEqual(started.code, Runner.EXIT.passed, Arr.join(started.lines, "\n"));
        for (const { lines } of [failed, started]) {
          const said = Arr.join(lines, "\n");
          assert.include(said, "using [alloco_secret]");
          assert.notMatch(said, /hunter2abc|second-line-of-it/u);
        }
      }),
    );

    it.effect("makes up the secrets a recipe generates, and says which checks it skips", () =>
      Effect.gen(function* () {
        const app = `
slug: db
name: Database
kind: app
runtime:
  image: ${RUNTIME}
  user: { uid: 1000, gid: 1000 }
  stopSignal: SIGINT
variables:
  DB_PASSWORD: { secret: true, generate: { length: 32 } }
  GIVEN: { secret: true, generate: { length: 16 } }
readiness: { type: tcp, port: 5432 }
`;
        const outcome = yield* runCli(app, { sets: { GIVEN: "chosen-here" }, start: true });
        assert.strictEqual(outcome.code, Runner.EXIT.passed, Arr.join(outcome.lines, "\n"));
        assert.isTrue(has(outcome.lines, /^made up: DB_PASSWORD$/u));
        assert.isFalse(has(outcome.lines, /^made up: GIVEN$/u));
        assert.isTrue(has(outcome.serverEnv, /^DB_PASSWORD=[A-Za-z0-9]{32}$/u));
        assert.include([...outcome.serverEnv], "GIVEN=chosen-here");
        assert.isTrue(has(outcome.lines, /^skipped: readiness: its tcp check is not watched/u));
        assert.isTrue(has(outcome.lines, /^running$/u));
        assert.isFalse(has(outcome.lines, /^ready:/u), "nothing it did not watch is called ready");
      }),
    );

    it.effect("keeps its volumes with --keep and copies each out with --out", () =>
      Effect.gen(function* () {
        const outcome = yield* runCli(PAPER, {
          sets: { MC_VERSION: "1.21.4" },
          keep: true,
          out: "/work/out",
        });
        assert.strictEqual(outcome.code, Runner.EXIT.passed, Arr.join(outcome.lines, "\n"));
        assert.strictEqual(outcome.volumes.length, 1);
        assert.isTrue(
          has(
            outcome.lines,
            /^kept volume alloco\.recipe-test\.op_|^kept volume alloco\.test\.op_/u,
          ),
        );
        assert.isTrue(has(outcome.lines, /^out: \/work\/out\/data\.tar \(9 bytes\)$/u));
        const tar = yield* outcome.host.entry("/work/out/data.tar");
        assert.strictEqual(tar?.type, "file");
        assert.strictEqual(outcome.containers, 0);
      }),
    );

    it.effect("fails with 1 on the first failing step, cleaning up all the same", () =>
      Effect.gen(function* () {
        const outcome = yield* runCli(
          PAPER,
          { sets: { MC_VERSION: "1.21.4" }, start: true },
          {
            workerExits: [0, 3],
          },
        );
        assert.strictEqual(outcome.code, Runner.EXIT.failed);
        assert.isTrue(
          has(
            outcome.lines,
            /^FAIL "Download" \(install step 1\) failed \(exit code 3\)\. Check the step log\.$/u,
          ),
        );
        assert.isFalse(has(outcome.lines, /^PASS/u));
        assert.strictEqual(outcome.containers, 0);
        assert.deepStrictEqual(outcome.volumes, []);
      }),
    );

    it.effect(
      "fails with 1 when the save is never confirmed, and still asks the server to stop",
      () =>
        Effect.gen(function* () {
          const saveSent = yield* Deferred.make<void>();
          const fiber = yield* Effect.forkChild(
            runCli(
              PAPER,
              { sets: { MC_VERSION: "1.21.4" }, start: true },
              { confirmsSave: false, saveSent },
            ),
          );
          yield* Deferred.await(saveSent);
          yield* Effect.replicateEffect(Effect.yieldNow, 16);
          yield* TestClock.adjust("60 seconds");
          const outcome = yield* Fiber.join(fiber);
          assert.strictEqual(outcome.code, Runner.EXIT.failed);
          assert.isTrue(has(outcome.lines, /^FAIL unt_\w+ did not confirm its save: /u));
          assert.deepStrictEqual(outcome.stdin, ["save-all flush", "stop"]);
          assert.strictEqual(outcome.containers, 0);
          assert.deepStrictEqual(outcome.volumes, []);
        }),
    );

    it.effect("removes the worker and the volumes when interrupted mid-step", () =>
      Effect.gen(function* () {
        const outcome = yield* runCli(
          PAPER,
          { sets: { MC_VERSION: "1.21.4" } },
          { interruptOnWorker: true },
        );
        assert.strictEqual(outcome.code, INTERRUPTED);
        assert.strictEqual(outcome.containers, 0);
        assert.deepStrictEqual(outcome.volumes, []);
      }),
    );

    it.effect(
      "fails with 2 on an invalid recipe or missing values, before touching the engine",
      () =>
        Effect.gen(function* () {
          const invalid = yield* runCli(Str.replace("slug: paper", "slug: Paper")(PAPER), {});
          assert.strictEqual(invalid.code, Runner.EXIT.invalid);
          assert.isTrue(has(invalid.lines, /^FAIL invalid recipe:/u));
          const missing = yield* runCli(PAPER, {});
          assert.strictEqual(missing.code, Runner.EXIT.invalid);
          assert.isTrue(has(missing.lines, /MC_VERSION is required/u));
          const unknown = yield* runCli(PAPER, { sets: { MC_VERSION: "1", NOPE: "x" } });
          assert.strictEqual(unknown.code, Runner.EXIT.invalid);
          assert.isTrue(has(unknown.lines, /--set: a key is no variable of paper\. It has: /u));
          assert.isFalse(has(unknown.lines, /NOPE/u), "it may be the secret itself");
          const unreadable = yield* runCli(PAPER, { recipePath: "/nonexistent/recipe.yaml" });
          assert.strictEqual(unreadable.code, Runner.EXIT.invalid);
          assert.deepStrictEqual(unreadable.volumes, []);
        }),
    );
  },
);
