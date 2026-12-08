/** Streamed downloads: written to a file or stdout a chunk at a time, never held whole. */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { HttpClientResponse } from "effect/http";
import * as Ref from "effect/Ref";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { EXIT, stop } from "./Exit.ts";
import * as Input from "./Input.ts";

const sinkOf = (out: string) =>
  out === Input.STDIN
    ? Effect.map(Stdio.Stdio, (stdio) => stdio.stdout({ endOnDone: false }))
    : Effect.map(FileSystem.FileSystem, (fs) => fs.sink(out));

/**
 * Writes `response`'s body to `out` (`-` for stdout) as it arrives and returns how many bytes it
 * wrote. A download cut short removes the partial file and fails, naming `what`.
 */
export const save = Effect.fn("Transfers.save")(function* (
  response: HttpClientResponse.HttpClientResponse,
  out: string,
  what: string,
) {
  const written = yield* Ref.make(0);
  const sink = yield* sinkOf(out);
  yield* response.stream.pipe(
    Stream.tap((chunk) => Ref.update(written, (total) => total + chunk.length)),
    Stream.run(sink),
    Effect.catch((error) =>
      Effect.andThen(
        out === Input.STDIN
          ? Effect.void
          : Effect.ignore(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(out))),
        stop(EXIT.failed, `error: download of ${what} failed: ${error.message}`),
      ),
    ),
  );
  return yield* Ref.get(written);
});
