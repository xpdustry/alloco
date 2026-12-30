import { Api, LostAnswers, Routes, SESSION_COOKIE, userAgent } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";

import * as Credentials from "./CredentialStore.ts";

/** Without the node's own `Origin` it refuses a change made with a session cookie. */
const headersOf = ({ server, credential }: Credentials.Connection) => ({
  origin: server.origin,
  "user-agent": userAgent("cli"),
  ...Option.match(credential, {
    onNone: () => ({}),
    onSome: ({ kind, secret }): Readonly<Record<string, string>> =>
      kind === "token"
        ? { authorization: `Bearer ${Redacted.value(secret)}` }
        : { cookie: `${SESSION_COOKIE}=${Redacted.value(secret)}` },
  }),
});

/** Follows no redirect: a 307 or 308 would replay the credential and the body to another origin. */
const transformFor = (connection: Credentials.Connection) => (client: HttpClient.HttpClient) =>
  client.pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeaders(headersOf(connection))),
    HttpClient.transformResponse((effect) =>
      Effect.provideService(effect, FetchHttpClient.RequestInit, { redirect: "manual" }).pipe(
        Effect.flatMap(LostAnswers.whole),
      ),
    ),
  );

export const make = (connection: Credentials.Connection) =>
  HttpApiClient.make(Api, {
    baseUrl: connection.server.origin,
    transformClient: transformFor(connection),
  });

export const connect = Effect.flatMap(Credentials.resolve, make);

/** The node at `connection` as a plain client, whose URLs are paths on it. */
export const makeRaw = (connection: Credentials.Connection) =>
  Effect.map(HttpClient.HttpClient, (client) =>
    transformFor(connection)(client).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl(connection.server.origin)),
    ),
  );

/** Sends `request`, whose URL is a path on the node, and fails unless its status is 2xx. */
export const send = Effect.fn("Client.send")(function* (
  request: HttpClientRequest.HttpClientRequest,
) {
  const client = yield* Effect.flatMap(Credentials.resolve, makeRaw);
  const response = yield* client.execute(request);
  return yield* HttpClientResponse.filterStatusOk(response);
});

export type Values = Readonly<Record<string, unknown>>;

/** The fields of a struct on the wire; none for anything else. */
export const asValues = (value: unknown): Values =>
  Predicate.isObject(value) && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};

export interface Request {
  readonly params: Values;
  readonly query: Values;
  readonly payload: Values;
}

export const EMPTY: Request = { params: {}, query: {}, payload: {} };

/** Calls an endpoint in wire format; `undefined` when it answers with nothing. */
export const request = Effect.fn("Client.request")(function* (
  key: Routes.Route,
  { params, query, payload }: Request,
) {
  const endpoint = Routes.endpointOf(key);
  const asked = HttpClientRequest.make(endpoint.method)(Routes.pathOf(endpoint, params)).pipe(
    HttpClientRequest.setUrlParams(
      Arr.map(Object.entries(query), ([name, value]) => [name, String(value)] as const),
    ),
  );
  const response = yield* send(
    endpoint.payload.size === 0 ? asked : HttpClientRequest.bodyJsonUnsafe(asked, payload),
  );
  return response.status === 204 ? undefined : yield* response.json;
});
