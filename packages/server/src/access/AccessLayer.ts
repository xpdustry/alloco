import * as Layer from "effect/Layer";

import * as Authenticator from "./Authenticator.ts";
import * as Authorizer from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import * as Organisations from "./Organisations.ts";
import * as People from "./People.ts";

export const layer = (options: Credentials.Options & Organisations.Options = {}) =>
  Layer.mergeAll(Authenticator.layer, Organisations.layer(options), People.layer).pipe(
    Layer.provideMerge(Authorizer.layer),
    Layer.provideMerge(Credentials.layer(options)),
  );
