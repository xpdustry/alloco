import { Errors } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpEffect, type HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as GatewayConfig from "#domains/CaddyConfig.ts";

const isTooManyRequests = Schema.is(Errors.TooManyRequests);

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PROXY_TOKEN = Str.toLowerCase(GatewayConfig.PROXY_TOKEN_HEADER);
const CLIENT_IP = Str.toLowerCase(GatewayConfig.CLIENT_IP_HEADER);

/**
 * Resolves the client IP for login throttling.
 * Accepts the forwarded client IP header only from loopback peers presenting this boot's gateway
 * proxy token, where Caddy sets `{http.vars.client_ip}` from verified Cloudflare peers or the remote peer.
 */
export const clientAddress = (
  request: HttpServerRequest.HttpServerRequest,
  verifyProxy: (presented: string | undefined) => boolean,
) => {
  const peer = Option.getOrElse(request.remoteAddress, () => "unknown");
  const forwarded = request.headers[CLIENT_IP];
  if (
    LOOPBACK_PEERS.has(peer) &&
    verifyProxy(request.headers[PROXY_TOKEN]) &&
    forwarded !== undefined
  ) {
    const trimmed = Str.trim(forwarded);
    if (trimmed !== "") return trimmed;
  }
  return peer;
};

/** Sends a throttled answer's wait as `Retry-After` too. */
export const sayingWhen = <A, E extends { readonly _tag: string }, R>(
  answer: Effect.Effect<A, E | Errors.TooManyRequests, R>,
) =>
  Effect.tapError(answer, (problem) =>
    isTooManyRequests(problem)
      ? HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(
            HttpServerResponse.setHeader(
              response,
              "retry-after",
              String(problem.retryAfterSeconds),
            ),
          ),
        )
      : Effect.void,
  );
