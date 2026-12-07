import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import * as Standalone from "./Standalone.ts";

/** Routes logs to stderr so stdout carries only command output, and uses `node:http` so Fetch's bad-port list (e.g. 4190) cannot block loopback probes. */
const platform = Layer.mergeAll(
  NodeServices.layer,
  NodeHttpClient.layerNodeHttp,
  Layer.succeed(Logger.LogToStderr, true),
);

NodeRuntime.runMain(Standalone.run(process.argv.slice(2)).pipe(Effect.provide(platform)), {
  teardown: Standalone.teardown,
});
