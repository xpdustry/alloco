import { Catalog, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Query, UiHttpApi } from "effect/ui";

import { Problem } from "../ui/problem.ts";
import { AllocoClient } from "./AllocoClient.ts";
import { batchedRead } from "./batchedRead.ts";
import type { Topic } from "./eventTopics.ts";
import { follows, followsUnit } from "./follows.ts";
import { PanelApi } from "./PanelApi.ts";

const contract = { api: PanelApi, client: AllocoClient } as const;

const IN_UNIT: ReadonlyArray<Topic> = ["unit", "operation", "port", "variables", "domain"];

export class GetFleet extends Query.Service<GetFleet>()("panel/GetFleet", {
  args: { params: Schema.Struct({ orgId: Ids.OrgId }) },
  success: Catalog.Fleet,
  error: Problem,
  ...follows("project", "unit", "operation", "recipe", "organisation", "access"),
}) {
  static readonly layer = GetFleet.toLayer(
    Effect.map(AllocoClient, ({ catalog }) => {
      const read = batchedRead({
        one: (orgId: Ids.OrgId) => catalog.getFleet({ params: { orgId } }),
        many: (orgIds) =>
          Effect.map(catalog.getFleets({ query: { orgIds } }), ({ cursor, fleets }) =>
            fleets.map(
              ({ organisationId, ...fleet }) => [organisationId, { cursor, ...fleet }] as const,
            ),
          ),
      });
      return ({ params: { orgId } }) => read(orgId);
    }),
  );
}

export class ListProjects extends UiHttpApi.QueryService<ListProjects>()("panel/ListProjects", {
  ...contract,
  ...follows("project"),
  group: "catalog",
  endpoint: "listProjects",
}) {}

export class ListUnits extends UiHttpApi.QueryService<ListUnits>()("panel/ListUnits", {
  ...contract,
  ...follows(...IN_UNIT),
  group: "catalog",
  endpoint: "listUnits",
}) {}

export class GetUnit extends UiHttpApi.QueryService<GetUnit>()("panel/GetUnit", {
  ...contract,
  ...followsUnit(...IN_UNIT),
  group: "catalog",
  endpoint: "getUnit",
}) {}

export class ListRecipes extends UiHttpApi.QueryService<ListRecipes>()("panel/ListRecipes", {
  ...contract,
  ...follows("recipe"),
  group: "catalog",
  endpoint: "listRecipes",
}) {}

export const QueriesLive = Layer.mergeAll(
  GetFleet.layer,
  ListProjects.layer,
  ListUnits.layer,
  GetUnit.layer,
  ListRecipes.layer,
).pipe(Layer.provide(AllocoClient.layer));
