import { Retention } from "@alloco/contract";
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as Effect from "effect/Effect";
import { HttpEffect, type HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Str from "effect/String";

export const MAX_INBOUND_BYTES = 16 * 1024;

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

/** Both headers, as Node asks before it hands a request over as an upgrade. */
export const isWebSocket = (request: HttpServerRequest.HttpServerRequest) =>
  Str.toLowerCase(request.headers["upgrade"] ?? "") === "websocket" &&
  /(?:^|,)\s*upgrade\s*(?:,|$)/iu.test(request.headers["connection"] ?? "");

export const upgrade = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.orDie(request.upgrade).pipe(
    Effect.tap(() =>
      HttpEffect.appendPreResponseHandler(() =>
        Effect.succeed(HttpServerResponse.empty({ status: 101 })),
      ),
    ),
  );
