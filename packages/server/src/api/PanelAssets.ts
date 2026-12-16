/**
 * Serves the built panel (`packages/panel/dist`) with SPA `index.html` fallback for browser routes.
 * Reserves `/v1` for the API so unmatched API paths return 404 instead of `index.html`.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerRespondable,
  HttpStaticServer,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

export interface Options {
  /** Directory containing the built panel; skipped if `index.html` is absent. */
  readonly dir: string;
}

const RESERVED = "v1";

const decoded = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/**
 * Whether `url` is below `/v1` however it is spelled (`/V1/x`, `//v1/x`, `/%761/x`, `/v1;x`): the
 * router matches one spelling only, and any other must still be the API's 404, not the panel.
 */
const isReserved = (url: string) => {
  const path = url.split("?")[0] ?? "";
  const first = path.split("/").find((segment) => segment !== "") ?? "";
  return decoded(first).toLowerCase().split(/[/;]/u)[0] === RESERVED;
};

export const layer = (options: Options) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const built = yield* fs.exists(path.join(options.dir, "index.html"));
      if (!built) return;
      const router = yield* HttpRouter.HttpRouter;
      const files = yield* HttpStaticServer.make({ root: options.dir, spa: true });
      const notFound = (request: HttpServerRequest.HttpServerRequest) =>
        new HttpServerError.HttpServerError({
          reason: new HttpServerError.RouteNotFound({ request }),
        });
      const handler = Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
        isReserved(request.url) ? Effect.fail(notFound(request)) : files,
      ).pipe(Effect.catch(HttpServerRespondable.toResponse));
      yield* router.add("GET", "/*", handler);
    }),
  );
