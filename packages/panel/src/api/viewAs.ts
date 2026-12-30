import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

import * as LostAnswers from "./lostAnswers.ts";

const READ_ONLY = "Viewing is read-only. Exit the view to make changes.";

/** Requests that change nothing although they are not GETs, and the ways out of a view. */
const ALLOWED: ReadonlySet<string> = new Set([
  "/api/me/view",
  "/api/auth/logout",
  "/api/checks",
  "/api/recipe-checks",
  "/api/me/pairings/preview",
  "/api/system/update/check",
]);

const PREVIEW = /^\/api\/units\/[^/]+\/managed-files\/preview$/u;

const REFUSAL = {
  type: "https://alloco.dev/problems/forbidden",
  status: 403,
  title: "Permission denied",
  detail: READ_ONLY,
  missing: [],
} as const;

let viewing = false;
/** A view that starts or ends: `made` once the node has done it, and until the tab learns who it shows. */
let changing: { readonly held: Deferred.Deferred<void>; readonly made: boolean } | null = null;

const settle = () => {
  if (changing !== null) Deferred.doneUnsafe(changing.held, Effect.void);
  changing = null;
};

/**
 * Follows what this tab shows. The server refuses every change during a view, but all tabs share
 * the session: a tab left open past the end of the view still shows the other person's screen.
 */
export const showAs = (inView: boolean) => {
  viewing = inView;
  if (changing?.made === true) settle();
};

/**
 * Holds reads back while a view starts or ends: the screens on show would ask for what only the
 * person before may read.
 */
export const changeEyes = <A, E, R>(change: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const { held } = changing ?? { held: Deferred.makeUnsafe<void>() };
    changing = { held, made: false };
    return Effect.onExit(change, (exit) =>
      Effect.sync(() => {
        if (Exit.isSuccess(exit)) changing = { held, made: true };
        else settle();
      }),
    );
  });

/** Whether a view started or ended, and the tab does not know yet who it shows. */
export const isBetweenEyes = () => changing?.made === true;

/** The refusal for a change that does not go through `layerFetch`, or null outside a view. */
export const refusalOfView = () => (viewing ? REFUSAL : null);

const isHeldBack = (method: string, path: string) => {
  if (!viewing || method === "GET" || method === "HEAD" || ALLOWED.has(path)) return false;
  return !(method === "POST" && PREVIEW.test(path));
};

/** What a person may read, unlike the page itself and what tells who they are. */
const isPersonal = (path: string) => /^\/api\/(?!(?:events|me)(?:\/|$))/u.test(path);

const pathOf = (url: string) => new URL(url, globalThis.location.href).pathname;

/** Answers a change with the server's refusal, without sending it, while this tab shows a view. */
export const layerFetch = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(
    HttpClient.HttpClient,
    HttpClient.transform((response, request) =>
      Effect.suspend(() => {
        const { method } = request;
        const path = pathOf(request.url);
        if (isHeldBack(method, path))
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(REFUSAL, {
                status: REFUSAL.status,
                headers: { "content-type": "application/problem+json" },
              }),
            ),
          );
        return changing !== null && method === "GET" && isPersonal(path)
          ? Effect.andThen(Deferred.await(changing.held), response)
          : response;
      }),
    ),
  ),
).pipe(Layer.provide(LostAnswers.layer), Layer.provide(FetchHttpClient.layer));
