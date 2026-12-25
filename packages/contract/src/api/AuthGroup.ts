import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Access from "../Access.ts";
import { TooManyRequests } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as Pairings from "../Pairings.ts";
import * as Pins from "../Pins.ts";
import { Authentication } from "./Authentication.ts";
import { SharedRefusals, created, removed } from "./Endpoints.ts";
import * as Session from "./SessionEndpoints.ts";

const CodeQuery = { code: Schema.String.check(Schema.isMinLength(1)) };

export class AuthGroup extends HttpApiGroup.make("auth")
  .add(
    Session.logout,
    Session.me,
    HttpApiEndpoint.delete("stopViewing", "/me/view", { success: removed, error: SharedRefusals }),
    HttpApiEndpoint.get("listPins", "/me/pins", { success: Pins.PinList, error: SharedRefusals }),
    HttpApiEndpoint.put("updatePin", "/me/pins", {
      payload: Pins.PinUpdate,
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listSessions", "/me/sessions", {
      success: Access.SessionList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("revokeSession", "/me/sessions/:sessionId", {
      params: { sessionId: Ids.SessionId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("acceptInvite", "/me/invites/accept", {
      payload: Access.InviteCode,
      success: created(Access.Membership),
      error: SharedRefusals,
    }),
    // Pairing codes use POST bodies so they never appear in HTTP access logs.
    HttpApiEndpoint.post("previewPairing", "/me/pairings/preview", {
      payload: Pairings.PairingCode,
      success: Pairings.PairingPreview,
      error: [...SharedRefusals, TooManyRequests],
    }),
    HttpApiEndpoint.post("approvePairing", "/me/pairings/approve", {
      payload: Pairings.PairingApproval,
      success: created(Access.AgentToken),
      error: [...SharedRefusals, TooManyRequests],
    }),
    HttpApiEndpoint.post("denyPairing", "/me/pairings/deny", {
      payload: Pairings.PairingCode,
      success: removed,
      error: [...SharedRefusals, TooManyRequests],
    }),
  )
  .middleware(Authentication)
  .add(
    HttpApiEndpoint.post("bootstrap", "/auth/bootstrap", {
      payload: Access.Bootstrap,
      success: Access.Bootstrapped.pipe(HttpApiSchema.status(201)),
      error: SharedRefusals,
    }),
    Session.login,
    HttpApiEndpoint.get("previewInvite", "/invites/preview", {
      query: CodeQuery,
      success: Access.InvitePreview,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("signUp", "/invites/accept", {
      payload: Access.InviteSignUp,
      success: Access.Membership.pipe(HttpApiSchema.status(201)),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("startPairing", "/auth/pairings", {
      payload: Pairings.PairingStart,
      success: Pairings.PairingStarted.pipe(HttpApiSchema.status(201)),
      error: [...SharedRefusals, TooManyRequests],
    }),
    HttpApiEndpoint.post("claimPairing", "/auth/pairings/claim", {
      payload: Pairings.PairingClaim,
      success: Pairings.PairingOutcome,
      error: SharedRefusals,
    }),
  ) {}
