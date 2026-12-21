/**
 * Serve the same tools as stdio at `/v1/mcp`. Limit request sizes, require a bearer token on
 * every request and bind each session to its opening token. Forward the caller's token to
 * `/v1` so tool calls go through the usual permission checks.
 */
import { Api } from "@alloco/contract";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  Headers,
  HttpClient,
  HttpEffect,
  HttpClientRequest,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { Authenticator } from "#access/Authenticator.ts";
import { Domains } from "#catalog/Domains.ts";
import * as Crypto from "#crypto/Crypto.ts";

import { MCP_PATH } from "./RouteNames.ts";
import { bearerOf, problemResponse } from "./Security.ts";

export const PATH = MCP_PATH;
/**
 * Sessions Effect keeps; past it, Effect drops the least recently used idle one, never a busy one.
 * At most, one token fills them all, each with its `initialize` of at most 64 KiB (64 MiB in all),
 * and pushes out idle sessions of others, whose clients initialise again. It can neither use nor
 * end a session it did not open, and a busy call always delivers its result.
 */
export const MaxSessions = Context.Reference<number>("alloco/api/McpHttp/MaxSessions", {
  defaultValue: () => 1024,
});
/** Above the largest tool argument (a 128 KiB text) and far below `/v1`'s 32 MiB. */
const BODY_LIMIT = ByteSize.mebibytes(2);
/** An `initialize` opens a session, which Effect keeps with its payload. */
const OPENING_LIMIT = ByteSize.kibibytes(64);
const SESSION_HEADER = "mcp-session-id";
const VERSION_HEADER = "mcp-protocol-version";
const STATELESS_VERSION = McpProtocol.v2026_07_28.protocolVersion;
/** Never a session's ID: Effect answers it as it answers any session it does not know. */
const NO_SESSION = "none";

const StatelessEnvelope = Schema.fromJsonString(
  Schema.Struct({
    method: Schema.String,
    params: Schema.Struct({
      _meta: Schema.Struct({
        "mcp.protocolVersion": Schema.Literal(STATELESS_VERSION),
      }),
    }),
  }),
);
const decodeStatelessEnvelope = Schema.decodeUnknownOption(StatelessEnvelope);
const decoder = new TextDecoder();

/** Confirmed stateless `2026-07-28` request, never a stateful `initialize` that opens a session. */
const isConfirmedStateless = (bytes: ArrayBuffer): boolean =>
  Option.exists(
    decodeStatelessEnvelope(decoder.decode(bytes)),
    ({ method }) => method !== "initialize",
  );

const unauthenticated = HttpServerResponse.setHeader(
  problemResponse(401, "unauthenticated", "Sign in or use a valid token"),
  "www-authenticate",
  'Bearer realm="alloco"',
);

const tooLarge = (limit: ByteSize.ByteSize) =>
  problemResponse(
    413,
    "payload-too-large",
    "Request body too large",
    `This MCP request takes at most ${ByteSize.format(limit)}.`,
  );

/** Reads a POST's body whole under its cap, so Effect reads it from memory; the refusal if it can't. */
const bodyRefusal = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
  if (request.method !== "POST") return Option.none<HttpServerResponse.HttpServerResponse>();
  const stateless = request.headers[VERSION_HEADER] === STATELESS_VERSION;
  const sessionless = request.headers[SESSION_HEADER] === undefined;
  const limit = !stateless && sessionless ? OPENING_LIMIT : BODY_LIMIT;
  if (Number(request.headers["content-length"] ?? "0") > limit) {
    return Option.some(tooLarge(limit));
  }
  const read = yield* Effect.result(
    Effect.provideService(request.arrayBuffer, HttpIncomingMessage.MaxBodySize, limit),
  );
  if (read._tag === "Success") {
    // A stateful `initialize` can still arrive with a `2026-07-28` header; hold it to 64 KiB too.
    if (
      stateless &&
      sessionless &&
      read.success.byteLength > OPENING_LIMIT &&
      !isConfirmedStateless(read.success)
    ) {
      return Option.some(tooLarge(OPENING_LIMIT));
    }
    return Option.none<HttpServerResponse.HttpServerResponse>();
  }
  const reason = read.failure.reason;
  return Option.some(
    reason._tag === "RequestParseError" && reason.reason === "BodyTooLarge"
      ? tooLarge(limit)
      : problemResponse(400, "bad-request", "Bad request"),
  );
});

const encoder = new TextEncoder();

/**
 * Session IDs as the client sees them: Effect's own, a dot, and a MAC over it and the token's ID
 * under a key made at boot. Only the token that opened a session can name it, and a restart
 * forgets every session anyway.
 */
const sealing = () => {
  const key = Crypto.randomHex(32);
  const macOf = (sessionId: string, tokenId: string) =>
    Crypto.hmacSha256Base64Url(key, `${sessionId}\n${tokenId}`);
  return {
    seal: (sessionId: string, tokenId: string) => `${sessionId}.${macOf(sessionId, tokenId)}`,
    /** Effect's ID inside `sealed` if `tokenId` opened it, else one no session has. */
    open: (sealed: string, tokenId: string) => {
      const dot = sealed.lastIndexOf(".");
      if (dot <= 0) return NO_SESSION;
      const sessionId = sealed.slice(0, dot);
      const mac = encoder.encode(sealed.slice(dot + 1));
      const expected = encoder.encode(macOf(sessionId, tokenId));
      return Crypto.equalDigest(expected, mac) ? sessionId : NO_SESSION;
    },
  };
};

/**
 * Admits `/v1/mcp` requests: a bearer token on each POST and DELETE (a cookie counts for nothing),
 * the session ID of the token that opened it or none, and a body read whole under its cap before
 * Effect reads it, which would answer a larger one as a JSON-RPC parse error.
 */
export const guard = HttpRouter.middleware(
  Effect.gen(function* () {
    const authenticator = yield* Authenticator;
    const sessions = sealing();

    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        // `Security` checked an `Origin`; Effect would refuse any it was not given a list of.
        const headers = Headers.remove(request.headers, "origin");
        if (request.method !== "POST" && request.method !== "DELETE") {
          return yield* Effect.provideService(
            httpEffect,
            HttpServerRequest.HttpServerRequest,
            request.modify({ headers }),
          );
        }
        const bearer = bearerOf(request.headers["authorization"]);
        if (bearer === undefined || bearer === "") return unauthenticated;
        const principal = yield* authenticator.authenticateBearer(Redacted.make(bearer)).pipe(
          Effect.asSome,
          Effect.catchTags({
            Unauthenticated: () => Effect.succeedNone,
            StoreError: Effect.die,
            StoreBusy: Effect.die,
            StoreFull: Effect.die,
          }),
        );
        if (Option.isNone(principal) || principal.value.kind !== "token") return unauthenticated;
        const tokenId = principal.value.id;
        const sealed = request.headers[SESSION_HEADER];
        const admitted = request.modify({
          headers:
            sealed === undefined
              ? headers
              : Headers.set(headers, SESSION_HEADER, sessions.open(sealed, tokenId)),
        });
        const refused = yield* bodyRefusal(admitted);
        if (Option.isSome(refused)) return refused.value;
        const response = yield* Effect.provideService(
          httpEffect,
          HttpServerRequest.HttpServerRequest,
          admitted,
        );
        // Effect names a new session in a handler of its own, which this one, added after, follows.
        yield* HttpEffect.appendPreResponseHandler((_request, sent) => {
          const opened = sent.headers[SESSION_HEADER];
          return Effect.succeed(
            opened === undefined
              ? sent
              : HttpServerResponse.setHeader(sent, SESSION_HEADER, sessions.seal(opened, tokenId)),
          );
        });
        return response;
      });
  }),
).layer;

/**
 * A client of the node on loopback that calls with the bearer of the MCP request it serves, and
 * with none outside one, which `/v1` refuses: it holds no credential of its own.
 */
export const client = (port: number) =>
  HttpApiClient.make(Api, {
    baseUrl: `http://127.0.0.1:${port}`,
    transformClient: HttpClient.mapRequestEffect((outgoing) =>
      Effect.map(Effect.serviceOption(HttpServerRequest.HttpServerRequest), (incoming) => {
        const named = HttpClientRequest.setHeader(outgoing, "user-agent", "alloco-mcp");
        const bearer = Option.flatMapNullishOr(incoming, (request) =>
          bearerOf(request.headers["authorization"]),
        );
        return Option.match(bearer, {
          onNone: () => named,
          onSome: (token) => HttpClientRequest.bearerToken(named, token),
        });
      }),
    ),
  });

/**
 * The node as the MCP client reached it, for links: its panel over HTTPS, a configured origin with
 * that host (port included), otherwise plain HTTP, as on loopback.
 */
export const originOf = (origins: ReadonlyArray<URL>) =>
  Effect.map(Effect.service(Domains), (domains) =>
    Effect.gen(function* () {
      const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
      const host = (Option.getOrUndefined(request)?.headers["host"] ?? "").toLowerCase();
      if (host === "") return "";
      const panel = yield* domains.panelHostname;
      if (host === panel) return `https://${panel}`;
      const configured = origins.find((url) => url.host === host);
      return configured === undefined ? `http://${host}` : configured.origin;
    }),
  );
