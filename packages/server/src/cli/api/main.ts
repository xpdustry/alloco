import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";

import * as Commands from "./Commands.ts";
import * as Exit from "./Exit.ts";

const main = Exit.run(Commands.root([]), process.argv.slice(2)).pipe(
  Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp]),
);

NodeRuntime.runMain(main, { teardown: Exit.teardown });
