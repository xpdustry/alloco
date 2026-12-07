import * as Effect from "effect/Effect";
import type { HttpClientError, HttpClientResponse } from "effect/http";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

class BodyTooLarge extends Schema.TaggedError<BodyTooLarge>()("BodyTooLarge", {
  maxBytes: Schema.Int,
}) {
  override get message() {
    return `the answer is larger than ${this.maxBytes} bytes`;
  }
}

const decoder = new TextDecoder();

export const KiB = 1024;
export const MiB = 1024 * KiB;

interface Read {
  readonly size: number;
  readonly chunks: Array<Uint8Array>;
}

/** Decodes the response stream as UTF-8, failing with `BodyTooLarge` as soon as it exceeds `maxBytes`. */
export const readText = (
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
): Effect.Effect<string, BodyTooLarge | HttpClientError.HttpClientError> =>
  response.stream.pipe(
    Stream.runFoldEffect(
      (): Read => ({ size: 0, chunks: [] }),
      (read: Read, chunk: Uint8Array): Effect.Effect<Read, BodyTooLarge> => {
        const size = read.size + chunk.length;
        if (size > maxBytes) return Effect.fail(BodyTooLarge.make({ maxBytes }));
        read.chunks.push(chunk);
        return Effect.succeed({ size, chunks: read.chunks });
      },
    ),
    Effect.map(({ size, chunks }) => {
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return decoder.decode(bytes);
    }),
  );
