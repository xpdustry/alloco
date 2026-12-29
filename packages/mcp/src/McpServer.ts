/** The CLI (stdio) and the node (Streamable HTTP) share the same tools and instructions. */
import { Api, type MissingRights, VERSION } from "@alloco/contract";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { Caller, NodeOrigin } from "./Refused.ts";
import { handlers, tools } from "./Tools.ts";

const INSTRUCTIONS = [
  "Start with alloco_overview to find IDs. The API calls a server a unit.",
  "For a recipe, pass `organisationId` to alloco_recipes_list and use `latestRevision.id` as `recipeRevisionId`. For a Git build, wait for `imageAvailable`, then pass `process.buildId` to alloco_unit_create. Update an existing server with alloco_unit_deploy.",
  "On `stale_revision`, read the resource again before retrying.",
  "If an operation is still running after `waitMs`, follow `operationId` with alloco_operation_get. Do not resubmit.",
  "Check `unit.runtime.ready` with alloco_unit_get and check alloco_alerts_list for failures or timeouts.",
  "Both the token and its owner need permission. On denial, check `missing`. If `extendUrl` is present, ask the owner to approve it before retrying, or build one with alloco_token_extend_url.",
  "For admin tasks not covered here (people, integrations, backup policies, settings, updates), use `alloco --help`.",
].join("\n");

/** Supported MCP protocol revisions, ordered newest first. */
const PROTOCOLS = [
  McpProtocol.v2026_07_28,
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2024_11_05,
] as const;

/** The tools over `http`, a client of the node, which is at `origin` for the caller. */
export const layer = (
  http: HttpClient.HttpClient,
  origin: Effect.Effect<string>,
  caller: MissingRights.Caller = "token",
) =>
  Layer.unwrap(
    Effect.map(HttpApiClient.makeWith(Api, { httpClient: http }), (api) =>
      handlers({ http: HttpClient.filterStatusOk(http), api, origin }),
    ),
  ).pipe(Layer.provide([Layer.succeed(NodeOrigin)(origin), Layer.succeed(Caller)(caller)]));

const registrations = (...node: Parameters<typeof layer>) =>
  McpServer.toolkit(tools).pipe(Layer.provide(layer(...node)));

const SERVER = {
  name: "alloco",
  version: VERSION,
  instructions: INSTRUCTIONS,
  protocols: PROTOCOLS,
};

export const stdio = (...node: Parameters<typeof layer>) =>
  McpServer.layerStdio({ ...SERVER, registrations: registrations(...node) });

/**
 * The router in `api/McpHttp.ts` authenticates each request and binds sessions to tokens.
 * Effect manages the sessions and enforces `maxSessions`.
 */
export const http = (options: {
  readonly http: HttpClient.HttpClient;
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
    registrations: registrations(options.http, options.origin),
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
  });
};
