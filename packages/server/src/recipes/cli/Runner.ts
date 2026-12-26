import { FileMode, Ids, Ownership } from "@alloco/contract";
import { type Recipe, stepsOf } from "@alloco/contract/recipe-format";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineInfo, IsolatedNetworkAttachment } from "@alloco/runtime/engine/EngineTypes.ts";
import { isStepWorker, Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { recipeMounts } from "@alloco/runtime/engine/VolumePresence.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Masker from "@alloco/runtime/worker/LogSecretMasker.ts";
import { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
import { SMALL_LIMITS } from "@alloco/runtime/worker/WorkerSpecs.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { madeUpSecret } from "../format/Generated.ts";
import * as Parser from "../format/Parser.ts";
import { RecipeNotReady } from "../format/RecipeFormatErrors.ts";
import * as RecipeRunner from "../RecipeRunner.ts";
import * as StepCompiler from "../StepCompiler.ts";

const OUT_DIRECTORY = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});
const OUT_FILE = FileMode.of({
  owner: { r: true, w: true },
  group: { r: true },
  other: { r: true },
});

export interface RecipeTestArgs {
  readonly recipePath: string;
  readonly sets: Readonly<Record<string, string>>;
  /** The keys of `sets` whose value was typed on the command line. */
  readonly typed: ReadonlyArray<string>;
  readonly start: boolean;
  readonly out: string | undefined;
  readonly keep: boolean;
  readonly image: string;
  readonly socket: string | undefined;
}

export interface Reporter {
  readonly line: (text: string) => Effect.Effect<void>;
}

export const EXIT = { passed: 0, failed: 1, invalid: 2 } as const;

class RecipeUnreadable extends Schema.TaggedError<RecipeUnreadable>()("RecipeUnreadable", {
  path: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `cannot read ${this.path}: ${this.detail}`;
  }
}

class OutRefused extends Schema.TaggedError<OutRefused>()("OutRefused", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `--out ${this.path}: ${this.reason}`;
  }
}

class SetRefused extends Schema.TaggedError<SetRefused>()("SetRefused", {
  problem: Schema.String,
}) {
  override get message() {
    return `--set: ${this.problem}`;
  }
}

/** Outside the address pool of a node on the same host, by default. */
const SUBNET = "10.254.254.0/24";
const SECRET_VERSION = "recipe-test";
const GiB = 1024 ** 3;
const MAX_OUT_BYTES = 256 * GiB;
const DEFAULT_STOP_GRACE_SECONDS = 10;
const LOG_TAIL_LINES = 40;
const INVALID_TAGS = new Set([
  "RecipeInvalid",
  "RecipeValuesInvalid",
  "RecipeUnreadable",
  "SetRefused",
]);

const skippedFeatures = (recipe: Recipe, info: EngineInfo): ReadonlyArray<string> => [
  "disk quotas: throwaway volumes have no byte or inode cap",
  ...(info.lsm === null ? ["AppArmor: this host does not have it"] : []),
  ...(Arr.some(recipe.volumes, (volume) => volume.shareGroup !== undefined)
    ? ["share-group ACLs: volumes use group GID without default ACLs"]
    : []),
  ...(recipe.managedFiles.length + recipe.keyPatches.length > 0
    ? ["managed files and key patches: only written by a live node before start"]
    : []),
  ...(recipe.ports.length > 0
    ? ["published ports: the test server is on a network of its own"]
    : []),
  ...Option.match(unwatchedCheck(recipe), {
    onNone: () => [],
    onSome: (type) => [`readiness: its ${type} check is not watched; the server need only run`],
  }),
];

/** The readiness check this test does not watch: only console lines are read here. */
const unwatchedCheck = (recipe: Recipe) => {
  const readiness = recipe.readiness;
  return "type" in readiness && readiness.type !== "console" && readiness.type !== "running"
    ? Option.some(readiness.type)
    : Option.none();
};

/** The given values, and a made-up secret for each variable that generates one and is not given. */
const withMadeUp = (recipe: Recipe, sets: Readonly<Record<string, string>>) => {
  const madeUp = Arr.filterMap(Object.entries(recipe.variables), ([name, variable]) =>
    variable.generate !== undefined && (sets[name] ?? "") === ""
      ? Result.succeed([name, madeUpSecret(variable.generate.length)] as const)
      : Result.failVoid,
  );
  return {
    values: { ...sets, ...Object.fromEntries(madeUp) },
    names: Arr.map(madeUp, ([name]) => name),
  };
};

/** The secrets among `values`, with each line of one that has several: a console prints by line. */
const secretsOf = (values: Parameters<typeof StepCompiler.runtimeSpec>[1]["values"]) =>
  Arr.flatMap(Object.values(values), (value) =>
    Str.isString(value)
      ? []
      : [
          value.secret,
          ...Arr.map(Str.split(Redacted.value(value.secret), "\n"), (line) => Redacted.make(line)),
        ],
  );

const usesRuntimeImage = (recipe: Recipe) =>
  Arr.some(stepsOf(recipe, "install"), (step) => "shell" in step && step.shell.image === "runtime");

const tail = (logs: string) =>
  Arr.join(Arr.takeRight(Arr.filter(Str.split(logs, "\n"), Str.isNonEmpty), LOG_TAIL_LINES), "\n");

const make = Effect.fn("RecipeTest.make")(function* (reporter: Reporter) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const engine = yield* Engine;
  const host = yield* Host;
  const workers = yield* WorkerRunner;
  const broker = yield* ConsoleBroker;
  const say = reporter.line;

  const pin = Effect.fn("RecipeTest.pin")(function* (ref: string) {
    const image = yield* engine.pullImage(ref).pipe(
      Effect.catchTags({
        EngineNotFound: () => engine.inspectImage(ref),
        EngineError: () => engine.inspectImage(ref),
      }),
    );
    const pinned = image.repoDigests[0] ?? image.id;
    yield* say(`image ${ref} -> ${pinned}`);
    return pinned;
  });

  const throwawayVolume = Effect.fn("RecipeTest.throwawayVolume")(function* (
    operationId: Ids.OperationId,
    name: string,
    keep: boolean,
  ) {
    const created = yield* Effect.acquireRelease(
      engine.createVolume({
        name: objectName(engine.installation, operationId, name),
        kind: "recipe-volume",
        labels: { [Label.operation]: operationId },
      }),
      (volume) =>
        keep
          ? say(`kept volume ${volume.name}`)
          : engine.removeVolume(volume.name).pipe(
              Effect.matchEffect({
                onFailure: (error) =>
                  say(`could not remove volume ${volume.name}: ${error.message}`),
                onSuccess: () => Effect.void,
              }),
            ),
    );
    return { name, engineVolume: created.name };
  });

  const throwawayNetwork = Effect.fn("RecipeTest.throwawayNetwork")(function* (
    operationId: Ids.OperationId,
  ) {
    const left = yield* engine.listNetworks({ [Label.kind]: "project-network" });
    yield* Effect.forEach(left, ({ id }) => engine.removeNetwork(id), {
      concurrency: 1,
      discard: true,
    });
    const name = objectName(engine.installation, operationId);
    yield* Effect.acquireRelease(
      engine.createNetwork({
        name,
        kind: "project-network",
        labels: { [Label.operation]: operationId },
        subnet: SUBNET,
      }),
      (id) => Effect.ignore(engine.removeNetwork(id)),
    );
    const attachment: IsolatedNetworkAttachment = { mode: "bridge", network: name };
    return attachment;
  });

  /** Removes step-worker containers before volume finalizers run because interrupted test runs never resume. */
  const removeContainersOf = (operationId: Ids.OperationId) =>
    engine.listContainers({ [Label.operation]: operationId }).pipe(
      Effect.flatMap((containers) =>
        Effect.forEach(
          Arr.filter(containers, isStepWorker),
          (container) => Effect.ignore(engine.removeContainer(container.id, { force: true })),
          { concurrency: 1, discard: true },
        ),
      ),
      Effect.ignore,
    );

  const onStep = (report: RecipeRunner.StepReport) =>
    say(`ok ${report.label} (${report.durationMs} ms)`);

  const echo = (unitId: string, redact: ReadonlyArray<Redacted.Redacted<string>>) =>
    Effect.flatMap(broker.subscribe(unitId), (live) =>
      Background.forkScoped(
        Loops.each(live, (line) =>
          say(
            `  ${line.stream === "stdin" ? ">" : line.stream === "stderr" ? "!" : "|"} ${Masker.masked(redact, line.text)}`,
          ),
        ),
      ),
    );

  const startAndStop = Effect.fn("RecipeTest.startAndStop")(function* (
    recipe: Recipe,
    operationId: Ids.OperationId,
    unitId: Ids.UnitId,
    runtime: string,
    volumes: ReadonlyArray<StepCompiler.MountedVolume>,
    network: IsolatedNetworkAttachment,
    values: Parameters<typeof StepCompiler.runtimeSpec>[1]["values"],
  ) {
    const spec = yield* Effect.fromResult(
      StepCompiler.runtimeSpec(recipe, {
        name: objectName(engine.installation, operationId, "server"),
        image: runtime,
        volumes,
        values,
        network,
        labels: { [Label.operation]: operationId, [Label.unit]: unitId },
      }),
    );
    const mounts = yield* recipeMounts(engine, spec.mounts ?? [], operationId);
    const id = yield* Effect.acquireRelease(
      engine.createContainer({ ...spec, mounts }),
      (container) => Effect.ignore(engine.removeContainer(container, { force: true })),
    );
    yield* Effect.acquireRelease(broker.attach(unitId, id, 1), () => broker.detach(unitId));
    yield* echo(unitId, secretsOf(values));
    const before = (yield* broker.readAfter(unitId)).lastSeq;
    yield* engine.startContainer(id);
    yield* say("started; waiting for readiness");
    const exited = Effect.map(engine.waitContainer(id), (exit) => exit.exitCode);
    const ready = yield* RecipeRunner.awaitReadiness(broker, unitId, recipe.readiness, {
      afterSeq: before,
      exited,
    });
    if (Option.isNone(ready)) {
      const state = (yield* engine.inspectContainer(id)).state;
      if (!state.running) {
        return yield* RecipeNotReady.make({
          unitId,
          reason: `exited with code ${state.exitCode} before ready`,
        });
      }
    }
    yield* say(
      Option.match(ready, {
        onNone: () => (Option.isSome(unwatchedCheck(recipe)) ? "running" : "ready: running"),
        onSome: (line) => `ready: ${line.text}`,
      }),
    );
    if (recipe.runtime.console) {
      const { saved } = yield* RecipeRunner.saveAndStop(broker, unitId, recipe.lifecycle);
      if (saved) yield* say("saved");
    }
    const grace = recipe.runtime.stopGraceSeconds ?? DEFAULT_STOP_GRACE_SECONDS;
    yield* engine.stopContainer(id, { timeoutSeconds: grace });
    const stopped = yield* exited.pipe(Effect.timeoutOption(Duration.seconds(grace + 5)));
    yield* say(
      Option.match(stopped, {
        onNone: () => "stop requested; container did not report exit status",
        onSome: (code) => `stopped with exit code ${code}`,
      }),
    );
  });

  const outDirectory = Effect.fn("RecipeTest.outDirectory")(function* (out: string) {
    const dir = path.resolve(out);
    const parent = path.dirname(dir);
    const leaf = path.basename(dir);
    if (leaf === "" || dir === parent) {
      return yield* OutRefused.make({ path: out, reason: "must be a path below /" });
    }
    yield* host.verifyNoSymlinkPath(parent, leaf, {
      createMissingDirs: true,
      dirMode: OUT_DIRECTORY,
    });
    const info = yield* host.statPath(parent, leaf);
    if (Option.isNone(info) || info.value.type !== "directory") {
      return yield* OutRefused.make({ path: out, reason: "not a directory" });
    }
    return { dir, owner: info.value };
  });

  /** `tar` reads each volume in a container: its files are not trusted on the host. */
  const exportVolumes = Effect.fn("RecipeTest.exportVolumes")(function* (
    operationId: Ids.OperationId,
    image: string,
    volumes: ReadonlyArray<StepCompiler.MountedVolume>,
    out: string,
  ) {
    const target = yield* outDirectory(out);
    for (const volume of volumes) {
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const mounts = yield* recipeMounts(
            engine,
            [{ type: "volume", name: volume.engineVolume, target: "/v", readOnly: true }],
            operationId,
          );
          const reader = yield* Effect.acquireRelease(
            engine.createContainer({
              name: objectName(engine.installation, operationId, `out-${volume.name}`),
              kind: "helper",
              labels: { [Label.operation]: operationId },
              image,
              user: { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) },
              capAdd: ["DAC_READ_SEARCH"],
              cmd: ["tar", "--create", "--directory=/v", "--numeric-owner", "."],
              streamsOutput: true,
              resources: SMALL_LIMITS,
              mounts,
              network: { mode: "none" },
            }),
            (container) => Effect.ignore(engine.removeContainer(container, { force: true })),
          );
          const session = yield* engine.attach(reader);
          const decoder = new TextDecoder();
          let said = "";
          const tar = session.output.pipe(
            Stream.tap(({ stream, chunk }) =>
              Effect.sync(() => {
                if (stream === "stderr") said = (said + decoder.decode(chunk)).slice(-1000);
              }),
            ),
            Stream.filter(({ stream }) => stream === "stdout"),
            Stream.map(({ chunk }) => chunk),
          );
          const written = yield* host
            .writeStreamToFile(target.dir, `${volume.name}.tar`, tar, {
              mode: OUT_FILE,
              uid: target.owner.uid,
              gid: target.owner.gid,
              maxBytes: MAX_OUT_BYTES,
            })
            .pipe(Background.forkScoped);
          yield* engine.startContainer(reader);
          const { exitCode } = yield* engine.waitContainer(reader);
          const size = yield* Fiber.join(written);
          return exitCode === 0
            ? size
            : yield* OutRefused.make({ path: out, reason: `tar failed: ${said}` });
        }),
      );
      yield* say(`out: ${target.dir}/${volume.name}.tar (${bytes} bytes)`);
    }
  });

  return Effect.fn("RecipeTest.test")(function* (args: RecipeTestArgs) {
    const text = yield* fs
      .readFileString(args.recipePath)
      .pipe(
        Effect.mapError((error) =>
          RecipeUnreadable.make({ path: args.recipePath, detail: error.message }),
        ),
      );
    const { recipe, hash } = yield* Effect.fromResult(Parser.parseNew(text));
    yield* say(`recipe ${recipe.slug} ${hash}`);
    const secret = args.typed.find((key) => recipe.variables[key]?.secret === true);
    if (secret !== undefined) {
      return yield* SetRefused.make({
        problem: `a secret never goes on the command line. Set $${secret} and pass --set ${secret}`,
      });
    }
    const known = Object.keys(recipe.variables);
    if (!Arr.every(Object.keys(args.sets), (key) => known.includes(key))) {
      return yield* SetRefused.make({
        problem: `a key is no variable of ${recipe.slug}. It has: ${Arr.join(known, ", ")}`,
      });
    }
    const given = withMadeUp(recipe, args.sets);
    for (const name of given.names) yield* say(`made up: ${name}`);
    const values = yield* Effect.fromResult(
      StepCompiler.resolveValues(recipe, given.values, SECRET_VERSION),
    );
    const redact = secretsOf(values);
    const info = yield* engine.info;
    for (const skipped of skippedFeatures(recipe, info)) yield* say(`skipped: ${skipped}`);

    const operationId = yield* Ids.make("op");
    const unitId = yield* Ids.make("unt");
    const installer = yield* pin(args.image);
    const runtime =
      args.start || usesRuntimeImage(recipe)
        ? yield* pin(recipe.runtime.image)
        : recipe.runtime.image;

    const volumes = yield* Effect.forEach(
      recipe.volumes,
      (volume) => throwawayVolume(operationId, volume.name, args.keep),
      { concurrency: 1 },
    );
    const network = yield* throwawayNetwork(operationId);
    yield* Effect.addFinalizer(() => removeContainersOf(operationId));
    const lender = StepCompiler.limitsOf(recipe);
    const prepare = yield* Effect.fromResult(
      StepCompiler.handOverSteps(recipe, volumes, installer),
    );
    yield* RecipeRunner.runSteps(
      RecipeRunner.workerPort(workers, operationId, { lender, redact }),
      prepare,
      onStep,
    );
    const install = yield* Effect.fromResult(
      StepCompiler.compile(recipe, "install", {
        images: { installer, runtime },
        volumes,
        values,
        network,
        unit: unitId,
      }),
    );
    yield* RecipeRunner.runSteps(
      RecipeRunner.workerPort(workers, operationId, {
        lender,
        redact,
        firstStepIdx: prepare.length,
      }),
      install,
      onStep,
    );
    if (args.start)
      yield* startAndStop(recipe, operationId, unitId, runtime, volumes, network, values);
    if (args.out !== undefined) yield* exportVolumes(operationId, installer, volumes, args.out);
    yield* say(`PASS ${recipe.slug}`);
  });
});

export const run = Effect.fn("RecipeTest.run")(function* (
  args: RecipeTestArgs,
  reporter: Reporter,
) {
  const test = yield* make(reporter);
  return yield* Effect.scoped(test(args)).pipe(
    Effect.matchEffect({
      onSuccess: () => Effect.succeed(EXIT.passed),
      onFailure: (error) =>
        Effect.gen(function* () {
          const logs = "logs" in error && Str.isString(error.logs) ? tail(error.logs) : "";
          yield* reporter.line(`FAIL ${error.message}`);
          if (logs !== "") yield* reporter.line(logs);
          return INVALID_TAGS.has(error._tag) ? EXIT.invalid : EXIT.failed;
        }),
    }),
  );
});
