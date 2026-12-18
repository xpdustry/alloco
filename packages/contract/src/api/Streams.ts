/**
 * Registers `/v1/events` (SSE) and `/v1/units/{unitId}/console` (WebSocket) in the OpenAPI
 * document with named frame schemas, since both are served alongside `HttpApi` rather than through it.
 */
import * as JsonSchema from "effect/JsonSchema";
import * as Predicate from "effect/Predicate";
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
const REFUSALS = {
  "400": problem("A malformed scope or cursor.", "BadRequestProblemEncoded"),
  "401": problem("Sign in, or present a token that is still valid.", "UnauthenticatedEncoded"),
  "403": problem("The caller lacks a right this needs.", "ForbiddenEncoded"),
  "404": problem("No such resource, or one the caller cannot see.", "NotFoundEncoded"),
};
const SECURITY = [{ bearer: [] }, { cookie: [] }];

const EVENTS = {
  get: {
    tags: ["events"],
    operationId: "events.stream",
    summary: "One `text/event-stream` per scope, each `data:` an `Event`.",
    description:
      "Fetch snapshots first, then subscribe from their `cursor` as `after`. A reconnect sends `Last-Event-ID`, which wins over `after`. A cursor the stream can no longer replay answers a `reset` event: fetch fresh snapshots and subscribe again. Comment lines are heartbeats.",
    parameters: [
      {
        name: "scope",
        in: "query",
        required: true,
        description: "`node`, `me`, `org:<id>`, `project:<id>` or `unit:<id>`.",
        schema: { type: "string" },
      },
      {
        name: "after",
        in: "query",
        required: false,
        description: "The `cursor` of the snapshot read last.",
        schema: ref("Cursor"),
      },
      {
        name: "Last-Event-ID",
        in: "header",
        required: false,
        description: "Set by `EventSource` on reconnect: the last event's `id`.",
        schema: { type: "string" },
      },
    ],
    security: SECURITY,
    responses: {
      "200": {
        description: "Events, as they commit, for as long as the credential holds.",
        content: { "text/event-stream": { schema: ref("Event") } },
      },
      ...REFUSALS,
    },
  },
};

const CONSOLE = {
  get: {
    tags: ["console"],
    operationId: "console.connect",
    summary: "A unit's console over a WebSocket: JSON text frames each way.",
    description:
      "The server sends `ConsoleServerFrame`s: lines after `after` replayed (or a `gap` to read over REST), then `ready`, then live lines. A caller holding `console.send` sends `ConsoleClientFrame`s, each answered by `sent`. The socket closes when the caller's `console.read` lapses.",
    parameters: [
      { name: "unitId", in: "path", required: true, schema: ref("UnitId") },
      {
        name: "after",
        in: "query",
        required: false,
        description: "Replay from the line after this `seq`.",
        schema: { type: "string" },
      },
    ],
    security: SECURITY,
    responses: {
      "101": {
        description: "Switched to the WebSocket protocol.",
        content: {
          "application/json": {
            schema: { oneOf: [ref("ConsoleServerFrame"), ref("ConsoleClientFrame")] },
          },
        },
      },
      ...REFUSALS,
      "426": problem("Upgrade to a WebSocket.", "BadRequestProblemEncoded"),
    },
  },
};

const record = (value: unknown): Record<string, unknown> =>
  Predicate.isObject(value) ? { ...value } : {};

export const withStreams = (spec: Record<string, unknown>): Record<string, unknown> => {
  const components = record(spec["components"]);
  const schemas = record(components["schemas"]);
  const frames = Object.assign({}, ...FRAMES.map(definitionsOf));
  const tags = Array.isArray(spec["tags"]) ? spec["tags"] : [];
  return {
    ...spec,
    paths: {
      ...record(spec["paths"]),
      "/v1/events": EVENTS,
      "/v1/units/{unitId}/console": CONSOLE,
    },
    components: { ...components, schemas: { ...frames, ...schemas } },
    tags: [...tags, { name: "events" }],
  };
};
