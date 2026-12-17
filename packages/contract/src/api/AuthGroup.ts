/** Endpoint group for sign-in, sign-out, caller sessions, invite redemption, and CLI pairing. */
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Access from "../Access.ts";
import { TooManyRequests } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as Pairings from "../Pairings.ts";
import * as Pins from "../Pins.ts";
import { Authentication } from "./Authentication.ts";
import { Refusals, created, removed } from "./Endpoints.ts";

const CodeQuery = { code: Schema.String.check(Schema.isMinLength(1)) };

export class AuthGroup extends HttpApiGroup.make("auth")
  .add(
    HttpApiEndpoint.post("logout", "/auth/logout", {
      success: HttpApiSchema.NoContent,
      error: Refusals,
    }),
    HttpApiEndpoint.get("me", "/me", { success: Access.Me, error: Refusals }),
    HttpApiEndpoint.delete("stopViewing", "/me/view", { success: removed, error: Refusals }),
    HttpApiEndpoint.get("listPins", "/me/pins", { success: Pins.PinList, error: Refusals }),
    HttpApiEndpoint.put("updatePin", "/me/pins", {
      payload: Pins.PinUpdate,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listSessions", "/me/sessions", {
      success: Access.SessionList,
      error: Refusals,
    }),
    HttpApiEndpoint.delete("revokeSession", "/me/sessions/:sessionId", {
      params: { sessionId: Ids.SessionId },
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.post("acceptInvite", "/me/invites/accept", {
      payload: Access.InviteCode,
      success: created(Access.Membership),
      error: Refusals,
    }),
    // Codes travel in bodies: request logs keep paths.
    HttpApiEndpoint.post("previewPairing", "/me/pairings/preview", {
      payload: Pairings.PairingCode,
      success: Pairings.PairingPreview,
      error: [...Refusals, TooManyRequests],
    }),
    HttpApiEndpoint.post("approvePairing", "/me/pairings/approve", {
      payload: Pairings.PairingApproval,
      success: created(Access.AgentToken),
      error: [...Refusals, TooManyRequests],
    }),
    HttpApiEndpoint.post("denyPairing", "/me/pairings/deny", {
      payload: Pairings.PairingCode,
      success: removed,
      error: [...Refusals, TooManyRequests],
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
    HttpApiEndpoint.post("startPairing", "/auth/pairings", {
      payload: Pairings.PairingStart,
      success: Pairings.PairingStarted.pipe(HttpApiSchema.status(201)),
      error: [...Refusals, TooManyRequests],
    }),
    HttpApiEndpoint.post("claimPairing", "/auth/pairings/claim", {
      payload: Pairings.PairingClaim,
      success: Pairings.PairingOutcome,
      error: Refusals,
    }),
  ) {}
