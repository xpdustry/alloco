import { Ids, Mods, ModsGroup, Undeclared } from "@alloco/contract";
import * as Context from "effect/Context";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { UiHttpApi } from "effect/ui";

import { lasting } from "../api/Mutations.ts";
import { tracked } from "../api/tracked.ts";

class ModsApi extends HttpApi.make("alloco")
  .add(ModsGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

class ModsClient extends Context.Service<ModsClient, HttpApiClient.ForApi<typeof ModsApi>>()(
  "panel/ModsClient",
) {
  static readonly layer = Layer.effect(ModsClient, HttpApiClient.make(ModsApi));
}

const contract = { api: ModsApi, client: ModsClient, group: "mods" } as const;

/** Files changed by hand raise no event, so the list reads again whenever the tab opens. */
export class ListMods extends UiHttpApi.QueryService<ListMods>()("panel/ListMods", {
  ...contract,
  endpoint: "listMods",
  staleTime: "0 seconds",
}) {
  static readonly layerLive = tracked(ListMods, {
    shape: "one",
    topics: ["unit"],
    ids: (_list, { params }) => [params.unitId],
    cursor: () => null,
  }).pipe(Layer.provide(ListMods.layer));
}

export class SearchMods extends UiHttpApi.QueryService<SearchMods>()("panel/SearchMods", {
  ...contract,
  endpoint: "searchMods",
  staleTime: "5 minutes",
}) {}

export class CheckModUpdates extends UiHttpApi.CommandService<CheckModUpdates>()(
  "panel/CheckModUpdates",
  {
    ...contract,
    endpoint: "checkModUpdates",
    args: { unitId: Ids.UnitId },
    request: ({ unitId }) => ({ params: { unitId } }),
    invalidates: ({ unitId }) => [ListMods.entry({ params: { unitId } })],
  },
) {}

export class ChangeMods extends UiHttpApi.CommandService<ChangeMods>()("panel/ChangeMods", {
  ...contract,
  endpoint: "changeMods",
  args: { unitId: Ids.UnitId, change: Mods.ModChange, name: Schema.String },
  request: ({ unitId, change }) => ({ params: { unitId }, payload: change }),
  invalidates: ({ unitId }) => [ListMods.entry({ params: { unitId } }), SearchMods],
}) {
  static readonly layerLasting = lasting(ChangeMods, ({ change, name }) => ({
    done: `${name} ${DONE[change.action]}`,
    refused: `Could not ${VERB[change.action]} ${name}`,
  })).pipe(Layer.provide(ChangeMods.layer));
}

const DONE = {
  install: "installed",
  update: "updated",
  turnOn: "turned on",
  turnOff: "turned off",
  remove: "removed",
} as const;

const VERB = {
  install: "install",
  update: "update",
  turnOn: "turn on",
  turnOff: "turn off",
  remove: "remove",
} as const;

/** The node serves a mod list icon at this path; a 404 means the mod has none. */
export const iconOf = (unitId: Ids.UnitId, repo: string) =>
  `/v1/units/${unitId}/mods/icons/${repo}`;

export const ModsLive = Layer.mergeAll(
  ListMods.layerLive,
  SearchMods.layer,
  CheckModUpdates.layer,
  ChangeMods.layerLasting,
).pipe(Layer.provideMerge(ModsClient.layer));
