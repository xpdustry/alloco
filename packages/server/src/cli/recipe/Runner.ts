import { FileMode, Ids } from "@alloco/contract";
import { type Recipe, stepsOf } from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import { Engine } from "#engine/Engine.ts";
import { isStepWorker, Label, objectName } from "#engine/Labels.ts";
import type { EngineInfo, NetworkAttachment } from "#engine/Objects.ts";
import * as Background from "#fibers/Background.ts";
import * as Loops from "#fibers/Loops.ts";
import { Host } from "#host/Host.ts";
import * as RecipeRunner from "#recipe-core/RecipeRunner.ts";
import * as Steps from "#recipe-core/Steps.ts";
import { RecipeNotReady } from "#recipe-format/Errors.ts";
import { madeUpSecret } from "#recipe-format/Generated.ts";
import * as Parser from "#recipe-format/Parser.ts";
import { SMALL_LIMITS } from "#worker/Specs.ts";
import { WorkerRunner } from "#worker/WorkerRunner.ts";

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

const BRIDGE = { mode: "bridge", network: "bridge" } as const satisfies NetworkAttachment;
const SECRET_VERSION = "recipe-test";
const GiB = 1024 ** 3;
const MAX_OUT_BYTES = 256 * GiB;
const DEFAULT_STOP_GRACE_SECONDS = 10;
const LOG_TAIL_LINES = 40;
const INVALID_TAGS = new Set(["RecipeInvalid", "RecipeValuesInvalid", "RecipeUnreadable"]);

const skippedFeatures = (recipe: Recipe, info: EngineInfo): ReadonlyArray<string> => {
  const lsm = Arr.some(
    info.securityOptions,
    (option) => Str.startsWith("name=apparmor")(option) || Str.startsWith("name=selinux")(option),
  );
  return [
    "disk quotas: throwaway Docker volumes have no byte or inode cap",
    ...(lsm ? [] : ["AppArmor: Docker engine has no active LSM profile"]),
    ...(Arr.some(recipe.volumes, (volume) => volume.shareGroup !== undefined)
      ? ["share-group ACLs: volumes use group GID without default ACLs"]
      : []),
    ...(recipe.managedFiles.length + recipe.keyPatches.length > 0
      ? ["managed files and key patches: only written by a live node before start"]
      : []),
    ...(recipe.ports.length > 0
      ? ["published ports: test container stays on the default bridge"]
      : []),
    ...Option.match(unwatchedCheck(recipe), {
      onNone: () => [],
      onSome: (type) => [`readiness: its ${type} check is not watched; the server need only run`],
    }),
  ];
};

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
        kind: "volume",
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

  const echo = (unitId: string) =>
    Effect.flatMap(broker.subscribe(unitId), (live) =>
      Background.forkScoped(
        Loops.each(live, (line) =>
          say(
            `  ${line.stream === "stdin" ? ">" : line.stream === "stderr" ? "!" : "|"} ${line.text}`,
          ),
        ),
      ),
    );

  const startAndStop = Effect.fn("RecipeTest.startAndStop")(function* (
    recipe: Recipe,
    operationId: Ids.OperationId,
    unitId: Ids.UnitId,
    runtime: string,
    volumes: ReadonlyArray<Steps.MountedVolume>,
    values: Parameters<typeof Steps.runtimeSpec>[1]["values"],
  ) {
    const spec = yield* Effect.fromResult(
      Steps.runtimeSpec(recipe, {
        name: objectName(engine.installation, operationId, "server"),
        image: runtime,
        volumes,
        values,
        network: BRIDGE,
        labels: { [Label.operation]: operationId, [Label.unit]: unitId },
      }),
    );
    const id = yield* Effect.acquireRelease(engine.createContainer(spec), (container) =>
      Effect.ignore(engine.removeContainer(container, { force: true })),
    );
    yield* Effect.acquireRelease(broker.attach(unitId, id, 1), () => broker.detach(unitId));
    yield* echo(unitId);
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

  /** Streams each volume out through Docker as a tar archive without unpacking untrusted files on the host. */
  const exportVolumes = Effect.fn("RecipeTest.exportVolumes")(function* (
    recipe: Recipe,
    operationId: Ids.OperationId,
    image: string,
    volumes: ReadonlyArray<Steps.MountedVolume>,
    out: string,
  ) {
    const target = yield* outDirectory(out);
    for (const volume of volumes) {
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* Effect.acquireRelease(
            engine.createContainer({
              name: objectName(engine.installation, operationId, `out-${volume.name}`),
              kind: "helper",
              labels: { [Label.operation]: operationId },
              image,
              user: recipe.runtime.user,
              cmd: ["true"],
              resources: SMALL_LIMITS,
              mounts: [{ type: "volume", name: volume.engineVolume, target: "/v", readOnly: true }],
              network: { mode: "none" },
            }),
            (container) => Effect.ignore(engine.removeContainer(container, { force: true })),
          );
          const archive = yield* engine.readArchive(reader, "/v");
          return yield* host.writeStreamToFile(target.dir, `${volume.name}.tar`, archive.tar, {
            mode: OUT_FILE,
            uid: target.owner.uid,
            gid: target.owner.gid,
            maxBytes: MAX_OUT_BYTES,
          });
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
    const given = withMadeUp(recipe, args.sets);
    for (const name of given.names) yield* say(`made up: ${name}`);
    const values = yield* Effect.fromResult(
      Steps.resolveValues(recipe, given.values, SECRET_VERSION),
    );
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
    yield* Effect.addFinalizer(() => removeContainersOf(operationId));
    const lender = Steps.limitsOf(recipe);
    const prepare = yield* Effect.fromResult(Steps.handOverSteps(recipe, volumes, installer));
    yield* RecipeRunner.runSteps(
      RecipeRunner.workerPort(workers, operationId, { lender }),
      prepare,
      onStep,
    );
    const install = yield* Effect.fromResult(
      Steps.compile(recipe, "install", {
        images: { installer, runtime },
        volumes,
        values,
        network: BRIDGE,
        unit: unitId,
      }),
    );
    yield* RecipeRunner.runSteps(
      RecipeRunner.workerPort(workers, operationId, { lender, firstStepIdx: prepare.length }),
      install,
      onStep,
    );
    if (args.start) yield* startAndStop(recipe, operationId, unitId, runtime, volumes, values);
    if (args.out !== undefined)
      yield* exportVolumes(recipe, operationId, installer, volumes, args.out);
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
