import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Effect from "effect/Effect";

import * as Exit from "./CliErrors.ts";
import * as Commands from "./Commands.ts";

const main = Exit.run(Commands.root([]), process.argv.slice(2)).pipe(
  Effect.provide([BunServices.layer, Client.layer]),
);

BunRuntime.runMain(main, { teardown: Exit.teardown });
