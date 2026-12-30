/** Run the registered MCP handlers against the authenticated /api test router. */
import * as McpServer from "@alloco/mcp/McpServer.ts";
import { tools } from "@alloco/mcp/Tools.ts";
import { bodyAs, Created, harness, ORIGIN } from "@alloco/server/api/TestHttp.ts";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpClientResponse, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const methodOf = (
  method: string,
): "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | undefined => {
  switch (method) {
    case "GET":
    case "HEAD":
    case "POST":
    case "PUT":
    case "PATCH":
    case "DELETE":
      return method;
    default:
      return undefined;
  }
};

export const mcpFor = Effect.fn("TestMcp.mcpFor")(function* (bearer: string) {
  const { send } = yield* harness;
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof send>>>();
  const http = HttpClient.make((request, url) => {
    const bytes = request.body._tag === "Uint8Array" ? request.body.body : undefined;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      headers[key] = value;
    }
    const method = methodOf(request.method);
    return send(`${url.pathname}${url.search}`, {
      ...(method === undefined ? {} : { method }),
      bearer,
      headers,
      ...(bytes === undefined ? {} : { bytes }),
    }).pipe(
      Effect.provideContext(services),
      Effect.map(({ response }) =>
        HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response)),
      ),
    );
  });
  const handlers = yield* Layer.build(
    McpServer.layer(
      http.pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl(ORIGIN))),
      Effect.succeed(ORIGIN),
    ),
  );
  const kit = yield* tools.pipe(Effect.provide(handlers));
  return (name: string, params: Schema.Json) =>
    kit
      .handle(name, params)
      .pipe(Effect.flatMap(Stream.runCollect), Effect.map(Arr.map((one) => one.encodedResult)));
});

export const mintToken = Effect.fn("TestMcp.mintToken")(function* (
  cookie: string,
  name: string,
  grants: ReadonlyArray<unknown>,
) {
  const { send } = yield* harness;
  return yield* send.post("/api/me/tokens", cookie, { expiresAt: null, name, grants }).pipe(
    Effect.tap((sent) => Effect.sync(() => assert.strictEqual(sent.status, 201))),
    bodyAs(Created),
  );
});
