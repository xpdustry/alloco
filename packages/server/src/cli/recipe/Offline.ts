import { Ids } from "@alloco/contract";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Runtime from "effect/Runtime";

import * as ConsoleBroker from "#console/ConsoleBroker.ts";
import * as Engine from "#engine/Engine.ts";
import * as Host from "#host/Host.ts";
import * as WorkerRunner from "#worker/WorkerRunner.ts";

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

const services = (args: Runner.RecipeTestArgs) => {
  const engine = Engine.layer({
    installation: INSTALLATION,
    ...(args.socket === undefined ? {} : { socketPath: args.socket }),
  });
  return Layer.mergeAll(WorkerRunner.layer, consoleLayer).pipe(
    Layer.provideMerge(engine),
    Layer.provideMerge(Host.layer()),
  );
};

const reporter: Runner.Reporter = { line: (text) => Console.log(text) };

/**
 * A recipe test has no node store, so no node counter. Its IDs name Docker objects under the one
 * installation every recipe test shares: long random ones keep two runs on one engine apart.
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
