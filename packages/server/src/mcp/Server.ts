/**
 * Runs the MCP server over stdio as newline-delimited JSON-RPC 2.0.
 * Stdout carries only protocol messages; diagnostics go to stderr.
 */
import { VERSION } from "@alloco/contract";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Framing from "./Framing.ts";
import * as Handlers from "./Handlers.ts";
import { tools } from "./Tools.ts";

const INSTRUCTIONS =
  "Manage game servers and web apps on an alloco node. Start with alloco_overview to discover IDs; games are created from a recipe revision listed by alloco_recipes_list. A tool refuses an argument it does not take, naming it and the ones it does. Each change tool makes one request, done whole or not at all; one that names a `revision` is refused as stale_revision when it moved since: read again first. alloco_build_create only builds an image: deploy it with alloco_unit_create or alloco_unit_edit naming process.buildId. Tools that start an operation wait `waitMs` for it: one still `running` is not a failure, follow it with alloco_operation_get and never send the change again. After starting a server or after a node reboot, read alloco_alerts_list: it says what alloco gave up on (a dependency that never became ready, a crash loop, a failed backup or certificate), and alloco_overview counts the open ones. A server is ready when its readiness check passes, which `startsAfter` waits for; alloco_unit_get shows it. Logs, lists and metrics are bounded per call: page or poll for more. alloco_node_status tells any member of the node whether it is up and about how much room it has; the full alloco_node_health report needs Node read. A token may do only what both it and its owner hold: a refusal names the `missing` rights and, when the owner holds them, an `extendUrl` to hand the owner, and retrying is pointless until they have opened it; to ask ahead of a task, build that link with alloco_token_extend_url.";

/** Supported stateful MCP protocol revisions, ordered newest first. */
const PROTOCOLS = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2024_11_05,
] as const;

const registrations = (api: Handlers.V1, origin: string) =>
  McpServer.toolkit(tools).pipe(Layer.provide(Handlers.layer(api, origin)));

/** Serves the tools over `api`, a client of the node at `origin`. */
export const stdio = (api: Handlers.V1, origin: string) =>
  McpServer.layerStdio({
    name: "alloco",
    version: VERSION,
    instructions: INSTRUCTIONS,
    protocols: PROTOCOLS,
    registrations: registrations(api, origin),
  }).pipe(Layer.provide(Framing.layer));

/**
 * Serves one tool, `alloco_not_connected`, that says why alloco cannot serve and how to fix it. An
 * MCP client hides what a server that exits printed, and shows a tool and its instructions.
 */
export const notConnected = (why: ReadonlyArray<string>) => {
  const text = why.join("\n");
  const toolkit = Toolkit.make(
    Tool.make("alloco_not_connected", {
      description: `alloco is not connected, so it has no other tools. ${text}`,
      success: Schema.String,
    }).annotate(Tool.Readonly, true),
  );
  return McpServer.layerStdio({
    name: "alloco",
    version: VERSION,
    instructions: `alloco is not connected. ${text}`,
    protocols: PROTOCOLS,
    registrations: McpServer.toolkit(toolkit).pipe(
      Layer.provide(toolkit.toLayer({ alloco_not_connected: () => Effect.succeed(text) })),
    ),
  }).pipe(Layer.provide(Framing.layer));
};
