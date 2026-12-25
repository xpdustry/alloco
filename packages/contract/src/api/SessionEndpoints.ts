import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api";

import * as Access from "../Access.ts";
import { TooManyRequests } from "../Errors.ts";
import { SharedRefusals } from "./SharedRefusals.ts";

export const me = HttpApiEndpoint.get("me", "/me", { success: Access.Me, error: SharedRefusals });

export const login = HttpApiEndpoint.post("login", "/auth/login", {
  payload: Access.Login,
  success: Access.SignedIn,
  error: [...SharedRefusals, TooManyRequests],
});

export const logout = HttpApiEndpoint.post("logout", "/auth/logout", {
  success: HttpApiSchema.NoContent,
  error: SharedRefusals,
});
