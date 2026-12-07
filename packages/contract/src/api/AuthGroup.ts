/** Endpoint group for sign-in, sign-out, caller sessions, and invite redemption. */
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Access from "../Access.ts";
import { TooManyRequests } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { Approved, Refusals, created, removed } from "./Endpoints.ts";

const CodeQuery = { code: Schema.String.check(Schema.isMinLength(1)) };

export class AuthGroup extends HttpApiGroup.make("auth")
  .add(
    HttpApiEndpoint.post("logout", "/auth/logout", {
      success: HttpApiSchema.NoContent,
      error: Refusals,
    }),
    HttpApiEndpoint.get("me", "/me", { success: Access.Me, error: Refusals }),
    HttpApiEndpoint.get("listSessions", "/me/sessions", {
      success: Access.SessionList,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("revokeSession", "/me/sessions/:sessionId", {
      params: { sessionId: Ids.SessionId },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.post("acceptInvite", "/me/invites/accept", {
      headers: Approved,
      payload: Access.InviteCode,
      success: created(Access.Membership),
      error: Refusals,
    }),
  )
  .middleware(Authentication)
  .add(
    HttpApiEndpoint.post("bootstrap", "/auth/bootstrap", {
      payload: Access.Bootstrap,
      success: Access.Bootstrapped.pipe(HttpApiSchema.status(201)),
      error: Refusals,
    }),
    HttpApiEndpoint.post("login", "/auth/login", {
      payload: Access.Login,
      success: Access.SignedIn,
      error: [...Refusals, TooManyRequests],
    }),
    HttpApiEndpoint.get("previewInvite", "/invites/preview", {
      query: CodeQuery,
      success: Access.InvitePreview,
      error: Refusals,
    }),
    HttpApiEndpoint.post("signUp", "/invites/accept", {
      payload: Access.InviteSignUp,
      success: Access.Membership.pipe(HttpApiSchema.status(201)),
      error: Refusals,
    }),
  ) {}
