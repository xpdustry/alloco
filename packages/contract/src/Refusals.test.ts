import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as LostAnswers from "./LostAnswers.ts";
import * as Refusals from "./Refusals.ts";

const request = HttpClientRequest.get("http://127.0.0.1/api/units/u/files");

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

  it.effect("takes an empty answer to a change for a lost one, unless it is a 204", () =>
    Effect.gen(function* () {
      const lost = (method: "GET" | "POST", status: number, type?: string) =>
        LostAnswers.whole(
          HttpClientResponse.fromWeb(
            HttpClientRequest.make(method)("http://node.test/api/backups/b/restore"),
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
      const change = HttpClientRequest.post("http://node.test/api/projects/p/builds");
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
