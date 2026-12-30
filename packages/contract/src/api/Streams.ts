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
  "400": problem("Malformed query.", "BadRequestProblemEncoded"),
  "401": problem("Sign in or provide a valid token.", "UnauthenticatedEncoded"),
  "403": problem("Missing required permission.", "ForbiddenEncoded"),
  "404": problem("Resource not found or inaccessible.", "NotFoundEncoded"),
};
const SECURITY: Array<OpenApi.OpenAPISecurityRequirement> = [{ bearer: [] }, { cookie: [] }];

const EVENTS: OpenApi.OpenAPISpecPathItem = {
  get: {
    tags: ["events"],
    operationId: "events.stream",
    summary: "SSE stream of `Event` payloads.",
    description:
      "Subscribe using a snapshot `cursor` as `after` (`Last-Event-ID` wins on reconnect). A `reset` event means refetch snapshots and resubscribe.",
    parameters: [
      {
        name: "scope",
        in: "query",
        required: true,
        description: "Everything visible to the caller.",
        schema: { type: "string", enum: ["all"] },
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
        description: "Last event `id` (overrides `after`).",
        schema: { type: "string" },
      },
    ],
    security: SECURITY,
    responses: {
      "200": {
        description: "Committed event stream.",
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
    summary: "Interactive unit console over WebSocket (JSON frames).",
    description:
      "Emits replayed `ConsoleServerFrame` lines after `after` (or `gap`), then `ready`, then live lines. Callers with `console.send` may send `ConsoleClientFrame` commands.",
    parameters: [
      { name: "unitId", in: "path", required: true, schema: ref("UnitId") },
      {
        name: "after",
        in: "query",
        required: false,
        description: "Replay lines after this `seq`.",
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
    "/api/events": EVENTS,
    "/api/units/{unitId}/console": CONSOLE,
  },
  components: {
    ...components,
    schemas: Object.assign({}, ...FRAMES.map(definitionsOf), components?.schemas),
  },
  tags: [...tags, { name: "events" }],
});
