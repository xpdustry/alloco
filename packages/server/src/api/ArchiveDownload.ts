import * as Effect from "effect/Effect";
import { HttpPlatform, HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export const response = Effect.fn("Download.response")(function* <E, E2>(
  open: Effect.Effect<number | Uint8Array, E, Scope.Scope> | undefined,
  stream: Stream.Stream<Uint8Array, E2>,
  options: {
    readonly contentType: string;
    readonly contentLength: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly status?: number;
    readonly offset?: number;
  },
) {
  const platform = yield* Effect.serviceOption(HttpPlatform.HttpPlatform);
  if (open === undefined || Option.isNone(platform) || platform.value.platform !== "bun") {
    return HttpServerResponse.stream(stream, options);
  }
  const file = yield* open;
  const offset = options.offset ?? 0;
  if (typeof file !== "number") {
    return HttpServerResponse.uint8Array(
      file.subarray(offset, offset + options.contentLength),
      options,
    );
  }
  // Bun borrows numeric fds for sendfile, so pass `/proc/self/fd/<fd>` for an independent fd.
  // `yieldNow` keeps `file` open until Bun reopens it when the response resolves; recheck on Bun upgrades.
  yield* Effect.addFinalizer(() => Effect.yieldNow);
  const served = yield* platform.value
    .fileResponse(`/proc/self/fd/${file}`, {
      ...options,
      bytesToRead: options.contentLength,
    })
    .pipe(Effect.orDie);
  return served.pipe(
    HttpServerResponse.removeHeader("etag"),
    HttpServerResponse.removeHeader("last-modified"),
  );
});
