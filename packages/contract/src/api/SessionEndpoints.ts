import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Access from "../Access.ts";
import { TooManyRequests } from "../Errors.ts";
import { Pinned } from "../Pins.ts";
import { SharedRefusals } from "./SharedRefusals.ts";

export const MeSnapshot = Schema.Struct({
  ...Access.Me.fields,
  organisations: Access.OrganisationList.fields.organisations,
  pins: Pinned,
}).annotate({
  identifier: "MeSnapshot",
  description:
    "Caller, effective permissions, visible organisations and pins at one cursor. Tokens have no pins. While viewing as someone, this shows their organisations and pins.",
});

export const me = HttpApiEndpoint.get("me", "/me", { success: MeSnapshot, error: SharedRefusals });

export const login = HttpApiEndpoint.post("login", "/auth/login", {
  payload: Access.Login,
  success: Access.SignedIn,
  error: [...SharedRefusals, TooManyRequests],
});

export const logout = HttpApiEndpoint.post("logout", "/auth/logout", {
  success: HttpApiSchema.NoContent,
  error: SharedRefusals,
});
