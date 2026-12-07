import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as Refusals from "./Refusals.ts";

const request = HttpClientRequest.post("http://127.0.0.1/v1/units/u/files");

const responseOf = (status: number, body: string, contentType: string) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(body, { status, headers: { "content-type": contentType } }),
  );

describe("Refusals.read", () => {
  it.effect("reads a problem body carried by a DecodeError on an undeclared 4xx status", () =>
    Effect.gen(function* () {
      const response = responseOf(
        413,
        '{"status":413,"title":"Payload Too Large","detail":"too big"}',
        "application/problem+json",
      );
      const error = new HttpClientError.HttpClientError({
        reason: new HttpClientError.DecodeError({ request, response }),
      });
      const refusal = yield* Refusals.read(error);
      assert.strictEqual(refusal._tag, "problem");
      if (refusal._tag === "problem") {
        assert.strictEqual(refusal.status, 413);
        assert.strictEqual(refusal.title, "Payload Too Large");
        assert.strictEqual(refusal.problem["detail"], "too big");
      }
    }),
  );

  it.effect("returns status when an undeclared 4xx DecodeError carries plain text", () =>
    Effect.gen(function* () {
      const response = responseOf(413, "Request Entity Too Large", "text/plain");
      const error = new HttpClientError.HttpClientError({
        reason: new HttpClientError.DecodeError({ request, response }),
      });
      const refusal = yield* Refusals.read(error);
      assert.strictEqual(refusal._tag, "status");
      if (refusal._tag === "status") {
        assert.strictEqual(refusal.status, 413);
      }
    }),
  );

  it.effect("treats a DecodeError on a 2xx response as unreadable rather than unreachable", () =>
    Effect.gen(function* () {
      const response = responseOf(200, "not-json", "application/json");
      const error = new HttpClientError.HttpClientError({
        reason: new HttpClientError.DecodeError({ request, response }),
      });
      const refusal = yield* Refusals.read(error);
      assert.strictEqual(refusal._tag, "unreadable");
    }),
  );

  it.effect("treats a TransportError with no response as unreachable", () =>
    Effect.gen(function* () {
      const error = new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, description: "ECONNREFUSED" }),
      });
      const refusal = yield* Refusals.read(error);
      assert.strictEqual(refusal._tag, "unreachable");
    }),
  );
});
