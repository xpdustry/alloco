import { userAgent } from "@alloco/contract";
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";

/** Names Alloco to whoever is asked, unless the request already names it. */
const named = HttpClient.mapRequest((request) =>
  request.headers["user-agent"] === undefined
    ? HttpClientRequest.setHeader(request, "user-agent", userAgent())
    : request,
);

export const layer = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, named),
).pipe(
  Layer.provide(
    BunHttpClient.layerOptions({ redirect: "manual", decompress: false, timeout: false }),
  ),
);
