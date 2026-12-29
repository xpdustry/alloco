import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Access from "../Access.ts";
import { SharedRefusals, TooManyRequests } from "../Errors.ts";
import { Pinned } from "../Pins.ts";

// The panel loads this file first. `Endpoints.ts` would bring most schemas of the API with it.
const { get, post } = HttpApiEndpoint;

export const MeSnapshot = Schema.Struct({
  ...Access.Me.fields,
  organisations: Access.OrganisationList.fields.organisations,
  pins: Pinned,
}).annotate({
  identifier: "MeSnapshot",
  description:
    "Caller, permissions, visible orgs and pins (tokens have none; reflects viewed user while impersonating).",
});

export const me = get("me", "/me", { success: MeSnapshot });

export const login = post("login", "/auth/login", {
  payload: Access.Login,
  success: Access.SignedIn,
  error: [...SharedRefusals, TooManyRequests],
});

export const logout = post("logout", "/auth/logout", { success: HttpApiSchema.NoContent });
