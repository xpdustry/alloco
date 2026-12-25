/**
 * Subprocess for CliArgv.test.ts, which runs it by path: an MCP server that dies at start
 * (`dies`) or is interrupted as when stdin closes (`closes`), served as `alloco mcp` serves one.
 */
import * as Exit from "@alloco/cli/CliErrors.ts";
import { served } from "@alloco/server/app/Cli.ts";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const server =
  process.argv[2] === "dies"
    ? Layer.effectDiscard(Effect.die(new Error("a tool failed to register")))
    : Layer.effectDiscard(Effect.interrupt);

const mcp = Command.make("mcp", {}, () => served(server));

BunRuntime.runMain(Exit.run(mcp, []).pipe(Effect.provide(BunServices.layer)), {
  teardown: Exit.teardown,
});
