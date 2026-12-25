import { Forward, Retention } from "@alloco/contract";
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as Effect from "effect/Effect";
import { HttpEffect, type HttpServerRequest, HttpServerResponse } from "effect/http";

export const MAX_INBOUND_BYTES = Forward.FORWARD_BOUNDS.frameBytes;

export const layer = (port: number) =>
  BunHttpServer.layer({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: Retention.UPLOAD_MAX_BYTES,
    gracefulShutdownTimeout: "3 seconds",
    websocket: {
      maxPayloadLength: MAX_INBOUND_BYTES,
      highWaterMark: 1024 * 1024,
      backpressureLimit: 1024 * 1024,
      closeOnBackpressureLimit: true,
      sendPings: true,
      idleTimeout: 60,
    },
  });

export const upgrade = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.orDie(request.upgrade).pipe(
    Effect.tap(() =>
      HttpEffect.appendPreResponseHandler(() =>
        Effect.succeed(HttpServerResponse.empty({ status: 101 })),
      ),
    ),
  );
