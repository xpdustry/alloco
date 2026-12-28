import * as Layer from "effect/Layer";
import { UiHttpApi } from "effect/ui";

import { AllocoClient } from "./AllocoClient.ts";
import type { Topic } from "./eventTopics.ts";
import { follows, followsUnit } from "./follows.ts";
import { PanelApi } from "./PanelApi.ts";

const contract = { api: PanelApi, client: AllocoClient } as const;

const IN_UNIT: ReadonlyArray<Topic> = ["unit", "operation", "port", "variables", "domain"];

export class GetFleet extends UiHttpApi.QueryService<GetFleet>()("panel/GetFleet", {
  ...contract,
  group: "catalog",
  endpoint: "getFleet",
  ...follows("project", "unit", "operation", "recipe", "organisation", "access"),
}) {}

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
