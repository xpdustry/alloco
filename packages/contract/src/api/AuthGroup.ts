import { HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Access from "../Access.ts";
import { SharedRefusals, TooManyRequests } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as Pairings from "../Pairings.ts";
import * as Pins from "../Pins.ts";
import { Authentication } from "./Authentication.ts";
import { created, removed, del, get, post, put } from "./Endpoints.ts";
import * as Session from "./SessionEndpoints.ts";

const CodeQuery = { code: Schema.String.check(Schema.isMinLength(1)) };

export class AuthGroup extends HttpApiGroup.make("auth")
  .add(
    Session.logout,
    Session.me,
    del("stopViewing", "/me/view", { success: removed }),
    get("listPins", "/me/pins", { success: Pins.PinList }),
    put("updatePin", "/me/pins", { payload: Pins.PinUpdate, success: removed }),
    get("listSessions", "/me/sessions", { success: Access.SessionList }),
    del("revokeSession", "/me/sessions/:sessionId", {
      params: { sessionId: Ids.SessionId },
      success: removed,
    }),
    post("acceptInvite", "/me/invites/accept", {
      payload: Access.InviteCode,
      success: created(Access.Membership),
    }),
    // Pairing codes use POST bodies so they never appear in HTTP access logs.
    post("previewPairing", "/me/pairings/preview", {
      payload: Pairings.PairingCode,
      success: Pairings.PairingPreview,
      error: TooManyRequests,
    }),
    post("approvePairing", "/me/pairings/approve", {
      payload: Pairings.PairingApproval,
      success: created(Access.AgentToken),
      error: TooManyRequests,
    }),
    post("denyPairing", "/me/pairings/deny", {
      payload: Pairings.PairingCode,
      success: removed,
      error: TooManyRequests,
    }),
  )
  .middleware(Authentication)
  .add(
    post("bootstrap", "/auth/bootstrap", {
      payload: Access.Bootstrap,
      success: Access.Bootstrapped.pipe(HttpApiSchema.status(201)),
      error: SharedRefusals,
    }),
    Session.login,
    get("previewInvite", "/invites/preview", {
      query: CodeQuery,
      success: Access.InvitePreview,
      error: SharedRefusals,
    }),
    post("signUp", "/invites/accept", {
      payload: Access.InviteSignUp,
      success: Access.Membership.pipe(HttpApiSchema.status(201)),
      error: SharedRefusals,
    }),
    post("startPairing", "/auth/pairings", {
      payload: Pairings.PairingStart,
      success: Pairings.PairingStarted.pipe(HttpApiSchema.status(201)),
      error: [...SharedRefusals, TooManyRequests],
    }),
    post("claimPairing", "/auth/pairings/claim", {
      payload: Pairings.PairingClaim,
      success: Pairings.PairingOutcome,
      error: SharedRefusals,
    }),
  ) {}
