import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as LostAnswers from "./LostAnswers.ts";
import * as Refusals from "./Refusals.ts";

const request = HttpClientRequest.get("http://127.0.0.1/v1/units/u/files");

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

  it.effect("takes a POST that only reads for a read, and a claim for a change", () =>
    Effect.gen(function* () {
      const lost = (path: string) =>
        Refusals.read(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request: HttpClientRequest.post(`http://node.test/v1/${path}`),
            }),
          }),
        );
      const reveal = yield* lost("units/u/variables/KEY/reveal");
      const exported = yield* lost("system/master-key/export");
      const claim = yield* lost("auth/pairings/claim");
      assert.deepStrictEqual(
        [reveal._tag, exported._tag, claim._tag],
        ["unreachable", "unreachable", "unanswered"],
      );
    }),
  );

  it.effect("takes an empty answer to a change for a lost one, unless it is a 204", () =>
    Effect.gen(function* () {
      const lost = (method: "GET" | "POST", status: number, type?: string) =>
        LostAnswers.whole(
          HttpClientResponse.fromWeb(
            HttpClientRequest.make(method)("http://node.test/v1/backups/b/restore"),
            new Response(null, {
              status,
              headers: type === undefined ? {} : { "content-type": type },
            }),
          ),
        ).pipe(Effect.match({ onFailure: LostAnswers.isLost, onSuccess: () => false }));
      const answers = yield* Effect.all(
        [
          lost("POST", 200, "application/json"),
          lost("POST", 202),
          lost("POST", 204, "application/json"),
          lost("GET", 200, "application/json"),
        ],
        { concurrency: 1 },
      );
      assert.deepStrictEqual(answers, [true, true, false, false]);
    }),
  );

  it.effect("tells a change whose answer was lost from one that was never sent", () =>
    Effect.gen(function* () {
      const change = HttpClientRequest.post("http://node.test/v1/projects/p/builds");
      const failing = (code: string) =>
        Refusals.read(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request: change,
              cause: Object.assign(new Error(code), { code }),
            }),
          }),
        );
      const reset = yield* failing("ECONNRESET");
      const down = yield* failing("ECONNREFUSED");
      const noTls = yield* failing("EPROTO");
      assert.deepStrictEqual(
        [reset._tag, down._tag, noTls._tag],
        ["unanswered", "unreachable", "unreachable"],
      );
    }),
  );
});
