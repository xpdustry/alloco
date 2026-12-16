import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";

import { Api } from "../Api.ts";
import * as Errors from "../Errors.ts";
import * as Media from "../pure/Media.ts";

const decodePreview = HttpApiClient.decodeResponse(Api, {
  group: "files",
  endpoint: "previewFile",
});

const answer = (status: number, contentType: string, body: Uint8Array<ArrayBuffer> | string) =>
  HttpClientResponse.fromWeb(
    HttpClientRequest.get("http://node.test/v1/units/unt_1/files/media?path=/data/clip.mp4"),
    new Response(body, { status, headers: { "content-type": contentType } }),
  );

const decodeDownload = HttpApiClient.decodeResponse(Api, {
  group: "files",
  endpoint: "downloadFile",
});

describe("api/FilesGroup", () => {
  it.effect("reads a download back whole, as a range, or refused past the end", () =>
    Effect.gen(function* () {
      for (const status of [200, 206]) {
        const bytes = yield* decodeDownload(
          answer(status, "application/octet-stream", new Uint8Array([1, 2, 3])),
        );
        assert.deepStrictEqual([...bytes], [1, 2, 3], String(status));
      }
      const past = yield* decodeDownload(
        answer(
          416,
          "application/problem+json",
          '{"type":"https://alloco.dev/problems/range-not-satisfiable","title":"Range not satisfiable","status":416}',
        ),
      ).pipe(Effect.flip);
      assert.instanceOf(past, Errors.RangeNotSatisfiable);
    }),
  );

  it.effect("reads a preview back whole, as a range, or refused past the end", () =>
    Effect.gen(function* () {
      for (const type of Media.CONTENT_TYPES) {
        for (const status of [200, 206]) {
          const bytes = yield* decodePreview(answer(status, type, new Uint8Array([1, 2, 3])));
          assert.deepStrictEqual([...bytes], [1, 2, 3], `${status} ${type}`);
        }
      }
      const past = yield* decodePreview(
        answer(
          416,
          "application/problem+json",
          '{"type":"https://alloco.dev/problems/range-not-satisfiable","title":"Range not satisfiable","status":416}',
        ),
      ).pipe(Effect.flip);
      assert.instanceOf(past, Errors.RangeNotSatisfiable);
    }),
  );
});
