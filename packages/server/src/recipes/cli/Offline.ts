import { Ids } from "@alloco/contract";
import * as Logger from "@alloco/core/observability/Logger.ts";
import * as ConsoleBroker from "@alloco/runtime/console/ConsoleBroker.ts";
import { Settings } from "@alloco/runtime/engine/EngineSettings.ts";
import * as EngineLive from "@alloco/runtime/engine/LiveEngine.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import * as WorkerRunner from "@alloco/runtime/worker/WorkerRunner.ts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import * as Runner from "./Runner.ts";

const INSTALLATION = "recipe-test";

const consoleLayer = Layer.unwrap(
  Effect.map(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.makeTempDirectoryScoped({ prefix: "alloco-recipe-test-" }),
    ),
    (consoleDir) => ConsoleBroker.layer({ consoleDir }),
  ),
);

/** Beside the node's own directories, which `alloco-node` mounts where runc can read them. */
const engine = ({ socket }: Runner.RecipeTestArgs) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { engineDir, stateDir, initPath, socketPath } = yield* Settings;
      const fs = yield* FileSystem.FileSystem;
      const host = yield* Host.Host;
      const home = `${engineDir}/${INSTALLATION}`;
      yield* fs.makeDirectory(home, { recursive: true });
      yield* host.acquireStoreLock(`${home}/lock`).pipe(
        Effect.catchTags({
          LockHeld: () => TestRunning.make({ home }),
        }),
      );
      return EngineLive.layer({
        installation: INSTALLATION,
        engineDir: home,
        stateDir: `${stateDir}-${INSTALLATION}`,
        initPath,
        socketPath: socket ?? socketPath,
        hostPorts: [],
      });
    }),
  );

class TestRunning extends Schema.TaggedError<TestRunning>()("TestRunning", {
  home: Schema.String,
}) {
  override get message() {
    return `Another recipe test uses ${this.home}. Wait for it to finish.`;
  }
}

const services = (args: Runner.RecipeTestArgs) =>
  Layer.mergeAll(WorkerRunner.layer, consoleLayer).pipe(
    Layer.provideMerge(engine(args)),
    Layer.provideMerge(Host.layer()),
    Layer.provideMerge(Logger.stderrLayer),
  );

const reporter: Runner.Reporter = { line: (text) => Console.log(text) };

/**
 * A recipe test has no node store, so no node counter. Its IDs name objects under the one
 * installation every recipe test shares: long random ones keep a run apart from what one before
 * it kept.
 */
const ids = Ids.minting(Ids.unprefixed());

export const test = (args: Runner.RecipeTestArgs) =>
  Effect.scoped(Effect.andThen(ids, Runner.run(args, reporter))).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: which layers depends on the flags.
    Effect.provide(services(args)),
  );

export const teardown: Runtime.Teardown = (exit, onExit) =>
  Exit.isSuccess(exit) && typeof exit.value === "number"
    ? onExit(exit.value)
    : Runtime.defaultTeardown(exit, onExit);
