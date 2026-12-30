import { VERSION } from "@alloco/contract";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as Client from "./HttpClientConfig.ts";

it.live("names Alloco and its version, unless the request does", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch: ({ headers }) => new Response(headers.get("user-agent")),
        }),
      ),
      (running) => Effect.promise(() => running.stop(true)),
    );
    const client = yield* HttpClient.HttpClient;
    const asked = HttpClientRequest.get(server.url.href);
    const heard = (request: HttpClientRequest.HttpClientRequest) =>
      Effect.flatMap(client.execute(request), ({ text }) => text);
    const plain = yield* heard(asked);
    assert.strictEqual(plain, `alloco/${VERSION}`);
    const own = yield* heard(HttpClientRequest.setHeader(asked, "user-agent", "other/1"));
    assert.strictEqual(own, "other/1");
  }).pipe(Effect.provide(Client.layer), Effect.scoped),
);
