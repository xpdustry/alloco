/**
 * Subprocess for CliArgv.test.ts, which runs it by path: an MCP server that dies at start
 * (`dies`) or is interrupted as when stdin closes (`closes`), served as `alloco mcp` serves one.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Exit from "#cli/api/Exit.ts";

import { served } from "./Cli.ts";

const server =
  process.argv[2] === "dies"
    ? Layer.effectDiscard(Effect.die(new Error("a tool failed to register")))
    : Layer.effectDiscard(Effect.interrupt);

const mcp = Command.make("mcp", {}, () => served(server));

NodeRuntime.runMain(Exit.run(mcp, []).pipe(Effect.provide(NodeServices.layer)), {
  teardown: Exit.teardown,
});
