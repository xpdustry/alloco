import { Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { ByteSpan, FileRange } from "./filePages.ts";
import { type FileProblem, fileProblem, fileProblemOf } from "./fileProblem.ts";
import { FilesClient } from "./filesHttpClient.ts";

const sizeIn = (range: string | undefined) => {
  const total = Number(range?.split("/")[1]);
  return Number.isSafeInteger(total) ? total : null;
};

const RANGE_IGNORED = fileProblem(
  "Could not read part of this file.",
  "Something between the browser and the node sent the whole file instead of the part asked for. Download it to read it.",
);

const firstBytes = (response: HttpClientResponse.HttpClientResponse, most: number) =>
  Effect.suspend(() => {
    let read = 0;
    return response.stream.pipe(
      Stream.takeUntil((chunk) => {
        read += chunk.length;
        return read >= most;
      }),
      Stream.runCollect,
      Effect.map((chunks) => {
        const bytes = new Uint8Array(read);
        let at = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, at);
          at += chunk.length;
        }
        return bytes;
      }),
    );
  });

const readAnswer = Effect.fn("readAnswer")(function* (
  response: HttpClientResponse.HttpClientResponse,
  span: ByteSpan,
) {
  const { status, headers } = response;
  if (status === 416) {
    const size = sizeIn(headers["content-range"]) ?? 0;
    return { bytes: new Uint8Array(), start: size, size };
  }
  if (status === 206) {
    const range = headers["content-range"];
    const start = Number(/^bytes (\d+)-/u.exec(range ?? "")?.[1]);
    const size = sizeIn(range);
    if (!Number.isSafeInteger(start) || size === null) return yield* Effect.fail(RANGE_IGNORED);
    const body = yield* response.arrayBuffer;
    return { bytes: new Uint8Array(body), start, size };
  }
  if (status !== 200) {
    const refusal = yield* response.json;
    return yield* Effect.fail(fileProblemOf(refusal));
  }
  const size = Number(headers["content-length"]);
  if (!Number.isSafeInteger(size) || "last" in span) return yield* Effect.fail(RANGE_IGNORED);
  const whole = yield* firstBytes(response, span.to);
  return { bytes: whole.subarray(span.from, span.to), start: Math.min(span.from, size), size };
});

export class FileRanges extends Context.Service<
  FileRanges,
  {
    readonly read: (
      unitId: Ids.UnitId,
      path: string,
      span: ByteSpan,
    ) => Effect.Effect<FileRange, FileProblem>;
  }
>()("panel/FileRanges") {
  static readonly layer = Layer.effect(
    FileRanges,
    Effect.map(FilesClient, ({ files }) =>
      FileRanges.of({
        read: Effect.fn("FileRanges.read")((unitId, path, span) =>
          files
            .downloadFile({
              params: { unitId },
              query: { path },
              headers: {
                range: "last" in span ? `bytes=-${span.last}` : `bytes=${span.from}-${span.to - 1}`,
              },
              responseMode: "response-only",
            })
            .pipe(
              Effect.flatMap((response) => readAnswer(response, span)),
              Effect.mapError(fileProblemOf),
            ),
        ),
      }),
    ),
  );
}
