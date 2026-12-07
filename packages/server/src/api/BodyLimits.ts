/**
 * Enforces streaming request body limits via `HttpIncomingMessage.MaxBodySize`, returning 413
 * immediately for both `Content-Length` and chunked bodies before buffering.
 */
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import { HttpIncomingMessage, HttpRouter, HttpServerRequest } from "effect/http";

import { DEFAULT_READ_BYTES } from "#storage/files/PathAccess.ts";
import { UPLOAD_CHUNK_BYTES } from "#storage/files/UploadChunks.ts";

/** Cap for JSON POST/PATCH bodies; the largest payload is an escaped 4 MiB managed file. */
const JSON_LIMIT = ByteSize.mebibytes(32);

/**
 * Cap for all PUT routes (raw file writes, upload chunks, settings, and key patches).
 * Keyed by HTTP method instead of URL patterns so alternate path forms cannot bypass the limit.
 */
const PUT_LIMIT = ByteSize.bytes(Math.min(DEFAULT_READ_BYTES, UPLOAD_CHUNK_BYTES));

const limitOf = (request: HttpServerRequest.HttpServerRequest) =>
  request.method === "PUT" ? PUT_LIMIT : JSON_LIMIT;

export const layer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      Effect.provideService(httpEffect, HttpIncomingMessage.MaxBodySize, limitOf(request)),
    ),
  { global: true },
);
