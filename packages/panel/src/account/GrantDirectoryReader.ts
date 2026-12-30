import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { ListRoles } from "../access/accountOrgNodeApi.ts";
import { GetFleet } from "../api/queries.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { fleetArgsOf, grantDirectoryOf, roleArgsOf, roleCheckArgsOf } from "./grantDirectory.ts";

export const GrantDirectoryReader = Html.component({
  name: "GrantDirectoryReader",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: {
    me: { query: GetMe, args: () => ({}) },
    fleets: { queryMany: GetFleet, args: ({ queries }) => fleetArgsOf(queries.me) },
    roleGates: {
      query: CheckAccess,
      args: ({ queries }) => roleCheckArgsOf(queries.me),
    },
    roles: {
      queryMany: ListRoles,
      args: ({ queries }) => roleArgsOf(queries.me, queries.roleGates),
    },
  },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  parts: (p) => grantDirectoryOf(p.queries),
});

export const GrantDirectoryLive = Layer.mergeAll(ListRoles.layer, CheckAccess.layerLive);
