import type { OpenApi } from "effect/http-api";
import * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";

import { ConsoleClientFrame, ConsoleServerFrame } from "../Console.ts";
import { Event } from "../Events.ts";

const FRAMES = [Event, ConsoleServerFrame, ConsoleClientFrame];

const definitionsOf = (schema: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  return JsonSchema.toMultiDocumentOpenApi3_1({
    dialect: document.dialect,
    schemas: [document.schema],
    definitions: document.definitions,
  }).definitions;
};

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const problem = (description: string, name: string) => ({
  description,
  content: { "application/problem+json": { schema: ref(name) } },
});
const REFUSALS: OpenApi.OpenAPISpecResponses = {
  "400": problem("Malformed scope or cursor.", "BadRequestProblemEncoded"),
  "401": problem("Sign in or provide a valid token.", "UnauthenticatedEncoded"),
  "403": problem("Missing required permission.", "ForbiddenEncoded"),
  "404": problem("Resource not found or inaccessible.", "NotFoundEncoded"),
};
const SECURITY: Array<OpenApi.OpenAPISecurityRequirement> = [{ bearer: [] }, { cookie: [] }];

const EVENTS: OpenApi.OpenAPISpecPathItem = {
  get: {
    tags: ["events"],
    operationId: "events.stream",
    summary: "Server-Sent Events (`text/event-stream`) delivering `Event` payloads for a scope.",
    description:
      "Fetch initial snapshots first, then subscribe using their `cursor` as `after`. On reconnect, `Last-Event-ID` takes precedence over `after`. If the cursor can no longer be replayed, the server sends a `reset` event; fetch fresh snapshots and resubscribe. Comment lines act as heartbeats.",
    parameters: [
      {
        name: "scope",
        in: "query",
        required: true,
        description:
          "Target scope: `all`, `node`, `me`, `org:<id>`, `project:<id>`, or `unit:<id>`. `all` streams your own account and every organisation you can see over one connection, and follows the organisations you join or leave. It includes the node's own events if you can read the node, and changes to the recipes you can see.",
        schema: { type: "string" },
      },
      {
        name: "after",
        in: "query",
        required: false,
        description: "Snapshot `cursor` to resume from.",
        schema: ref("Cursor"),
      },
      {
        name: "Last-Event-ID",
        in: "header",
        required: false,
        description: "Last received event `id`, sent automatically by `EventSource` on reconnect.",
        schema: { type: "string" },
      },
    ],
    security: SECURITY,
    responses: {
      "200": {
        description: "Stream of committed events while the credential remains valid.",
        content: { "text/event-stream": { schema: ref("Event") } },
      },
      ...REFUSALS,
    },
  },
};

const CONSOLE: OpenApi.OpenAPISpecPathItem = {
  get: {
    tags: ["console"],
    operationId: "console.connect",
    summary: "Interactive unit console over WebSocket using JSON text frames.",
    description:
      "The server emits `ConsoleServerFrame` messages: replayed lines after `after` (or a `gap` frame to fetch over REST), then `ready`, then live lines. Callers with `console.send` can send `ConsoleClientFrame` commands, each acknowledged with `sent`. The connection closes if `console.read` is revoked.",
    parameters: [
      { name: "unitId", in: "path", required: true, schema: ref("UnitId") },
      {
        name: "after",
        in: "query",
        required: false,
        description: "Replay lines after this sequence number (`seq`).",
        schema: { type: "string" },
      },
    ],
    security: SECURITY,
    responses: {
      "101": {
        description: "Upgraded to WebSocket.",
        content: {
          "application/json": {
            schema: { oneOf: [ref("ConsoleServerFrame"), ref("ConsoleClientFrame")] },
          },
        },
      },
      ...REFUSALS,
      "426": problem("WebSocket upgrade required.", "BadRequestProblemEncoded"),
    },
  },
};

export const withStreams = ({
  components,
  paths,
  tags = [],
  ...spec
}: Partial<OpenApi.OpenAPISpec>) => ({
  ...spec,
  paths: {
    ...paths,
    "/v1/events": EVENTS,
    "/v1/units/{unitId}/console": CONSOLE,
  },
  components: {
    ...components,
    schemas: Object.assign({}, ...FRAMES.map(definitionsOf), components?.schemas),
  },
  tags: [...tags, { name: "events" }],
});
