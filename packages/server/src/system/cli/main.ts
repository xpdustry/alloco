import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import * as Standalone from "./Standalone.ts";

const platform = Layer.mergeAll(
  BunServices.layer,
  Client.layer,
  Layer.succeed(Logger.LogToStderr, true),
);

BunRuntime.runMain(Standalone.run(process.argv.slice(2)).pipe(Effect.provide(platform)), {
  teardown: Standalone.teardown,
});
