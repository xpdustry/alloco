import * as Layer from "effect/Layer";

import * as Authenticator from "./Authenticator.ts";
import * as Authorizer from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import * as Memberships from "./Memberships.ts";
import * as Organisations from "./Organisations.ts";
import * as Pins from "./Pins.ts";
import * as Roles from "./Roles.ts";
import * as Shares from "./Shares.ts";
import * as Tokens from "./Tokens.ts";
import * as Users from "./Users.ts";

export const layer = (options: Credentials.Options & Organisations.Options = {}) =>
  Layer.mergeAll(
    Authenticator.layer,
    Organisations.layer(options),
    Roles.layer,
    Memberships.layer,
    Tokens.layer,
    Shares.layer,
    Users.layer,
    Pins.layer,
  ).pipe(Layer.provideMerge(Authorizer.layer), Layer.provideMerge(Credentials.layer(options)));
