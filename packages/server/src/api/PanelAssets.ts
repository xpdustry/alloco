/**
 * Serves the built panel (`packages/panel/dist`) with SPA `index.html` fallback for browser routes.
 * Reserves `/api` for the API so unmatched API paths return 404 instead of `index.html`.
 *
 * `index.html` is revalidated on every load: a browser keeping it past an update would ask for
 * the previous build's hashed `/assets/`, which the new build no longer has. Those are named by
 * their content, so they are kept for good.
 *
 * `index.html` names the build that serves it, so an open tab knows when an update left it behind.
 */
import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
  HttpStaticServer,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { NodeBuild } from "#system/NodeBuild.ts";

export interface Options {
  /** Directory containing the built panel; skipped if `index.html` is absent. */
  readonly dir: string;
}

const RESERVED = "api";
const HASHED = "/assets/";
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "no-cache";

/** How long a browser may keep what `url` names: hashed assets for good, the rest never unasked. */
const cacheControlOf = (url: string) =>
  (url.split("?")[0] ?? "").startsWith(HASHED) ? IMMUTABLE : REVALIDATE;

const decoded = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/**
 * Whether `url` is below `/api` however it is spelled (`/API/x`, `//api/x`, `/%61pi/x`, `/api;x`): the
 * router matches one spelling only, and any other must still be the API's 404, not the panel.
 */
const isReserved = (url: string) => {
  const path = url.split("?")[0] ?? "";
  const first = path.split("/").find((segment) => segment !== "") ?? "";
  return decoded(first).toLowerCase().split(/[/;]/u)[0] === RESERVED;
};

/** The file itself does not name the build, so it is never sent as it is. */
const isIndex = (url: string) => {
  const segments = decoded(url.split("?")[0] ?? "").split("/");
  return segments.filter((segment) => segment !== "" && segment !== ".").join("/") === "index.html";
};

export const layer = (options: Options) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { buildId } = yield* NodeBuild;
      const index = path.join(options.dir, "index.html");
      const built = yield* fs.exists(index);
      if (!built) return;
      const router = yield* HttpRouter.HttpRouter;
      const files = yield* HttpStaticServer.make({ root: options.dir, index: undefined });
      const notFound = (request: HttpServerRequest.HttpServerRequest) =>
        new HttpServerError.HttpServerError({
          reason: new HttpServerError.RouteNotFound({ request }),
        });
      /** Two images can hold the same file with the same date, so its ETag comes from what is sent. */
      const page = (request: HttpServerRequest.HttpServerRequest) =>
        Effect.mapBoth(fs.readFileString(index), {
          onFailure: () => notFound(request),
          onSuccess: (html) => {
            const build = `<meta name="alloco-build" content="${buildId}" />`;
            const body = html.replace("</head>", `${build}</head>`);
            const headers = { etag: `"${sha256Hex(body)}"` };
            return request.headers["if-none-match"]?.includes(headers.etag) === true
              ? HttpServerResponse.empty({ status: 304, headers })
              : HttpServerResponse.html(body).pipe(HttpServerResponse.setHeaders(headers));
          },
        });
      const isPage = ({ url, headers }: HttpServerRequest.HttpServerRequest) => {
        const asked = url.split("?")[0] ?? "";
        if (asked === "/") return true;
        return path.extname(asked) === "" && headers["accept"]?.includes("text/html") === true;
      };
      const served = (request: HttpServerRequest.HttpServerRequest) =>
        isIndex(request.url)
          ? page(request)
          : Effect.catchIf(
              files,
              ({ reason }) => reason._tag === "RouteNotFound" && isPage(request),
              () => page(request),
            );
      const handler = Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
        isReserved(request.url)
          ? Effect.fail(notFound(request))
          : served(request).pipe(
              Effect.map(
                HttpServerResponse.setHeader("cache-control", cacheControlOf(request.url)),
              ),
            ),
      ).pipe(Effect.catch(HttpServerRespondable.toResponse));
      yield* router.add("GET", "/*", handler);
    }),
  );
