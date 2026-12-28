import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { ListProjects, ListUnits } from "../../api/queries.ts";
import { GetMe } from "../../api/session.ts";
import { CheckAccess } from "../../api/sharedQueries.ts";
import { ListRoles } from "./accountOrgNodeApi.ts";
import {
  grantDirectoryOf,
  projectArgsOf,
  roleArgsOf,
  roleCheckArgsOf,
  unitArgsOf,
} from "./grantDirectory.ts";

export const GrantDirectoryReader = Html.component({
  name: "GrantDirectoryReader",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: {
    me: { query: GetMe, args: () => ({}) },
    projects: { queryMany: ListProjects, args: ({ queries }) => projectArgsOf(queries.me) },
    units: { queryMany: ListUnits, args: ({ queries }) => unitArgsOf(queries.projects) },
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

export const GrantDirectoryLive = Layer.mergeAll(ListRoles.layerLive, CheckAccess.layerLive);
