/** Run the registered MCP handlers against the authenticated /v1 test router. */
import { Api } from "@alloco/contract";
import * as McpHandlers from "@alloco/mcp/McpHandlers.ts";
import { type Refused, tools } from "@alloco/mcp/McpToolkit.ts";
import { Authenticator } from "@alloco/server/access/Authenticator.ts";
import { as, Created, harness, ORIGIN } from "@alloco/server/api/TestHttp.ts";
import { assert } from "@effect/vitest";
import type { AiError, Tool } from "effect/ai";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse, HttpServerResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

type Tools = typeof tools.tools;

export const refusal = (failure: Refused | AiError.AiError) =>
  "hint" in failure ? Effect.succeed(failure) : Effect.die(failure);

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
  const authenticator = yield* Authenticator;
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
      Effect.provideService(Authenticator, authenticator),
      Effect.map(({ response }) =>
        HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response)),
      ),
    );
  });
  const api = yield* HttpApiClient.make(Api, { baseUrl: ORIGIN }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
  );
  const handlers = yield* Layer.build(McpHandlers.layer(api, ORIGIN));
  const kit = yield* tools.pipe(Effect.provide(handlers));
  return <N extends keyof Tools>(name: N, params: Tool.ParametersEncoded<Tools[N]>) =>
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
  return yield* send("/v1/me/tokens", {
    method: "POST",
    cookie,
    json: { expiresAt: null, name, grants },
  }).pipe(
    Effect.tap((sent) => Effect.sync(() => assert.strictEqual(sent.status, 201))),
    Effect.flatMap((sent) => as(Created)(sent.json)),
  );
});
