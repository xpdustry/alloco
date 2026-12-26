/** The CLI (stdio) and the node (Streamable HTTP) share the same tools and instructions. */
import { type MissingRights, VERSION } from "@alloco/contract";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Handlers from "./McpHandlers.ts";
import { tools } from "./McpToolkit.ts";
import * as Skills from "./SkillResources.ts";
import * as Framing from "./StdioFraming.ts";

const INSTRUCTIONS = [
  "Start with alloco_overview to find organisation, project and server IDs. The API calls a server a unit. Page through lists and poll logs and metrics for more results.",
  "For a recipe, pass orgId to alloco_recipes_list and use latestRevision.id as recipeRevisionId. For a Git build, wait for imageAvailable, then pass process.buildId to alloco_unit_create. To put a new commit or image on an existing server, use alloco_unit_deploy.",
  "On stale_revision, read the resource again and review your change before retrying. Unknown arguments are rejected by name.",
  "If an operation is still running after waitMs, follow its operationId with alloco_operation_get. Do not resubmit the change.",
  "Check unit.runtime.ready with alloco_unit_get. A server waits for the dependencies in its startsAfter list. After a start or node reboot, check alloco_alerts_list for timeouts, crash loops, failed backups, certificate errors and nearly full volumes.",
  "Any member can check capacity with alloco_node_status. The full alloco_node_health report requires `node.read`.",
  "Find role IDs with alloco_roles_list. For an existing account, use alloco_people_list and alloco_member_grant. Otherwise alloco_invite_create returns a code shown only once.",
  "Both the token and its owner need permission. On denial, check missing. If given an extendUrl, ask the owner to review it and wait for approval before retrying. Use alloco_token_extend_url to request specific permissions in advance.",
  `Read ${Skills.DEPLOY_GITHUB_ACTION_URI} when setting up GitHub Actions deploys with the Alloco action.`,
].join("\n");

/** Supported MCP protocol revisions, ordered newest first. */
const PROTOCOLS = [
  McpProtocol.v2026_07_28,
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2024_11_05,
] as const;

/** Resolve relative links against the node the client used. */
const registrations = (
  api: Handlers.V1,
  origin: string | Effect.Effect<string>,
  caller?: MissingRights.Caller,
) =>
  Layer.merge(
    McpServer.toolkit(tools).pipe(Layer.provide(Handlers.layer(api, origin, caller))),
    Skills.layer,
  );

const SERVER = {
  name: "alloco",
  version: VERSION,
  instructions: INSTRUCTIONS,
  protocols: PROTOCOLS,
};

/** Serves the tools over `api`, a client of the node at `origin`, as `caller`. */
export const stdio = (api: Handlers.V1, origin: string, caller: MissingRights.Caller) =>
  McpServer.layerStdio({ ...SERVER, registrations: registrations(api, origin, caller) }).pipe(
    Layer.provide(Framing.layer),
  );

/**
 * The router in `api/McpHttp.ts` authenticates each request and binds sessions to tokens.
 * Effect manages the sessions and enforces `maxSessions`.
 */
export const http = (options: {
  readonly api: Handlers.V1;
  readonly origin: Effect.Effect<string>;
  readonly path: `/${string}`;
  readonly maxSessions: number;
}) =>
  McpServer.layerHttp({
    ...SERVER,
    path: options.path,
    allowSessionTermination: true,
    allowSubscriptions: false,
    maxSessions: options.maxSessions,
    registrations: registrations(options.api, options.origin),
  });

/**
 * Some clients hide stderr when a server exits. Expose the connection error and the fix
 * through the only tool available until the user signs in.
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
