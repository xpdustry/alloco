/** `/v1` authentication: a `Bearer` agent token or the panel's session cookie. */
import * as Context from "effect/Context";
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api";

import { Unauthenticated } from "../Errors.ts";
import type * as Ids from "../Ids.ts";

/** `HttpOnly` cookie name for browser sessions. */
export const SESSION_COOKIE = "alloco_session";

/** Request credential; holder details and permissions are loaded fresh on every request. */
export type Principal =
  | { readonly kind: "session"; readonly id: Ids.SessionId }
  | { readonly kind: "token"; readonly id: Ids.TokenId };

export class CurrentPrincipal extends Context.Service<CurrentPrincipal, Principal>()(
  "alloco/contract/CurrentPrincipal",
) {}

/**
 * Authenticates a `Bearer` agent token or session cookie. Middleware runs per request by design.
 *
 * @effect-expect-leaking HttpServerRequest | ParsedSearchParams | RouteContext
 */
export class Authentication extends HttpApiMiddleware.Service<
  Authentication,
  { provides: CurrentPrincipal }
>()("alloco/contract/Authentication", {
  error: Unauthenticated,
  security: {
    bearer: HttpApiSecurity.bearer,
    cookie: HttpApiSecurity.apiKey({ in: "cookie", key: SESSION_COOKIE }),
  },
}) {}
