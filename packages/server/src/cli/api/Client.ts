import { Api, SESSION_COOKIE } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Credentials from "./Credentials.ts";

export type V1 = HttpApiClient.ForApi<typeof Api>;

/** Sends `Origin` matching the node's origin so cookie-borne mutations pass CSRF checks, and identifies the CLI via `User-Agent`. */
const authorize =
  (connection: Credentials.Connection) => (request: HttpClientRequest.HttpClientRequest) => {
    const withOrigin = HttpClientRequest.setHeaders(request, {
      origin: connection.server.origin,
      "user-agent": "alloco-cli",
    });
    return Option.match(connection.credential, {
      onNone: () => withOrigin,
      onSome: (credential) =>
        credential.kind === "token"
          ? HttpClientRequest.bearerToken(withOrigin, Redacted.value(credential.secret))
          : HttpClientRequest.setHeader(
              withOrigin,
              "cookie",
              `${SESSION_COOKIE}=${Redacted.value(credential.secret)}`,
            ),
    });
  };

/** Disables automatic redirects so 307/308 responses cannot replay credentials or request bodies to another origin. */
export const make = (connection: Credentials.Connection) =>
  HttpApiClient.make(Api, {
    baseUrl: connection.server.origin,
    transformClient: (client) =>
      client.pipe(
        HttpClient.mapRequest(authorize(connection)),
        HttpClient.transformResponse((effect) =>
          Effect.provideService(effect, FetchHttpClient.RequestInit, { redirect: "manual" }),
        ),
      ),
  });

export const connect = Effect.flatMap(Credentials.resolve, make);
