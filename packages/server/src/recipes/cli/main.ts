import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Effect from "effect/Effect";

import * as Offline from "./Offline.ts";
import * as RecipeCommand from "./RecipeCommand.ts";

const main = RecipeCommand.run(process.argv.slice(2), Offline.test).pipe(
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the platform services the CLI parser and the run share.
  Effect.provide(BunServices.layer),
);

BunRuntime.runMain(main, { teardown: Offline.teardown });
