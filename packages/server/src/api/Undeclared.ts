/**
 * Rejects undeclared query parameters and request bodies across all `HttpApi` routes; declared
 * query and payload schemas reject unknown fields during decoding.
 */
import { Undeclared } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiError } from "effect/http-api";
import * as Layer from "effect/Layer";

import { queryOf } from "./StreamAdmission.ts";

interface Issue {
  readonly path: ReadonlyArray<string>;
  readonly message: string;
}

export const strayKeys = (
  request: HttpServerRequest.HttpServerRequest,
  takes: ReadonlyArray<string>,
): ReadonlyArray<Issue> =>
  Arr.map(
    Arr.filter(Arr.dedupe([...queryOf(request).keys()]), (key) => !takes.includes(key)),
    (key) => ({ path: ["query", key], message: "Unexpected key" }),
  );

/**
 * Reads the body within the route's size limit because requests can carry a body without
 * `Content-Length` or `Transfer-Encoding`; unreadable bodies are treated as present.
 */
const strayBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.arrayBuffer.pipe(
    Effect.map((bytes) => bytes.byteLength > 0),
    Effect.orElseSucceed(() => true),
    Effect.map((carried): ReadonlyArray<Issue> =>
      carried
        ? [{ path: ["payload"], message: "This operation does not accept a request body" }]
        : [],
    ),
  );

const make = Undeclared.of((httpEffect, { endpoint }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const errors = [
      ...(endpoint.query === undefined ? strayKeys(request, []) : []),
      ...(endpoint.payload.size === 0 ? yield* strayBody(request) : []),
    ];
    if (errors.length > 0) {
      return yield* HttpApiError.BadRequestProblem.make({
        detail: "Request validation failed",
        errors,
      });
    }
    return yield* httpEffect;
  }),
);

export const layer = Layer.succeed(Undeclared, make);
