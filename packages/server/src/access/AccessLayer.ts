import * as Layer from "effect/Layer";

import * as Authenticator from "./Authenticator.ts";
import * as Authorizer from "./Authorizer.ts";
import * as Credentials from "./CredentialSecrets.ts";
import * as Memberships from "./MembershipService.ts";
import * as Organisations from "./OrganisationService.ts";
import * as Users from "./PeopleService.ts";
import * as Pins from "./PinService.ts";
import * as Roles from "./RoleService.ts";
import * as Shares from "./ShareService.ts";
import * as Tokens from "./TokenService.ts";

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
