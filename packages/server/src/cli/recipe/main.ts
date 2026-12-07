import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";

import * as Offline from "./Offline.ts";
import * as RecipeCommand from "./RecipeCommand.ts";

const main = RecipeCommand.run(process.argv.slice(2), Offline.test).pipe(
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the platform services the CLI parser and the run share.
  Effect.provide(NodeServices.layer),
);

NodeRuntime.runMain(main, { teardown: Offline.teardown });
