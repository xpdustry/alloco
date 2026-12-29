import { Errors } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as GatewayConfig from "#domains/CaddyConfig.ts";
import type { CaddySync } from "#domains/CaddySync.ts";

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PROXY_TOKEN = GatewayConfig.PROXY_TOKEN_HEADER.toLowerCase();
const CLIENT_IP = GatewayConfig.CLIENT_IP_HEADER.toLowerCase();

/**
 * Who sign-ins are throttled by. The gateway names the client in a header, believed only from
 * this host with the token the gateway got at this boot.
 */
export const clientAddress = ({ verifyProxy }: Pick<CaddySync["Service"], "verifyProxy">) =>
  Effect.map(HttpServerRequest.HttpServerRequest, ({ headers, remoteAddress }) => {
    const peer = Option.getOrElse(remoteAddress, () => "unknown");
    const named = LOOPBACK_PEERS.has(peer) && verifyProxy(headers[PROXY_TOKEN]);
    return (named && headers[CLIENT_IP]?.trim()) || peer;
  });

const isTooManyRequests = Schema.is(Errors.TooManyRequests);

/** Sends a throttled answer's wait as `Retry-After` too. */
export const sayingWhen = <A, E, R>(answer: Effect.Effect<A, E, R>) =>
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
