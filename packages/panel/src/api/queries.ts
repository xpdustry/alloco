import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import { UiHttpApi } from "effect/ui";

import { problemOf } from "../ui/problem.ts";
import { AllocoClient } from "./AllocoClient.ts";
import { FleetTag, type Topic } from "./changes.ts";
import { LiveEvents } from "./LiveEvents.ts";
import { PanelApi } from "./PanelApi.ts";
import { live, tracked } from "./tracked.ts";

const contract = { api: PanelApi, client: AllocoClient, ...live } as const;

const IN_UNIT: ReadonlyArray<Topic> = ["unit", "operation", "port", "variables", "domain"];

const idsOf = (resources: ReadonlyArray<{ readonly id: string }>) => resources.map(({ id }) => id);

export class ListOrganisations extends UiHttpApi.QueryService<ListOrganisations>()(
  "panel/ListOrganisations",
  { ...contract, group: "access", endpoint: "listOrganisations" },
) {
  static readonly layerLive = tracked(ListOrganisations, {
    shape: "list",
    topics: ["organisation"],
    ids: ({ organisations }) => idsOf(organisations),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListOrganisations.layer));
}

export class GetFleet extends UiHttpApi.QueryService<GetFleet>()("panel/GetFleet", {
  ...contract,
  group: "catalog",
  endpoint: "getFleet",
  tags: [FleetTag],
  refetchInterval: (result) => {
    if (result._tag !== "Failure") return undefined;
    const { status } = problemOf(result.cause);
    return status === null || status >= 500 || status === 408 || status === 429
      ? "5 seconds"
      : undefined;
  },
}) {
  static readonly layerLive = GetFleet.toLayer(
    Effect.gen(function* () {
      const fetch = yield* GetFleet;
      const { fleetReads } = yield* LiveEvents;
      return Effect.fnUntraced(function* (args) {
        const reader = yield* Effect.fiber;
        yield* FiberSet.add(fleetReads, reader);
        return yield* fetch(args);
      });
    }),
  ).pipe(Layer.provide(GetFleet.layer));
}

export class ListProjects extends UiHttpApi.QueryService<ListProjects>()("panel/ListProjects", {
  ...contract,
  group: "catalog",
  endpoint: "listProjects",
}) {
  static readonly layerLive = tracked(ListProjects, {
    shape: "partition",
    topics: ["project"],
    ids: ({ projects }, { params }) => [params.orgId, ...idsOf(projects)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListProjects.layer));
}

export class ListUnits extends UiHttpApi.QueryService<ListUnits>()("panel/ListUnits", {
  ...contract,
  group: "catalog",
  endpoint: "listUnits",
}) {
  static readonly layerLive = tracked(ListUnits, {
    shape: "partition",
    topics: IN_UNIT,
    ids: ({ units }, { params }) => [params.projectId, ...idsOf(units)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListUnits.layer));
}

export class GetUnit extends UiHttpApi.QueryService<GetUnit>()("panel/GetUnit", {
  ...contract,
  group: "catalog",
  endpoint: "getUnit",
}) {
  static readonly layerLive = tracked(GetUnit, {
    shape: "one",
    topics: IN_UNIT,
    ids: (_, { params }) => [params.unitId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetUnit.layer));
}

export class ListRecipes extends UiHttpApi.QueryService<ListRecipes>()("panel/ListRecipes", {
  ...contract,
  group: "catalog",
  endpoint: "listRecipes",
}) {
  static readonly layerLive = tracked(ListRecipes, {
    shape: "list",
    topics: ["recipe"],
    ids: ({ recipes }) => idsOf(recipes),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListRecipes.layer));
}

export const QueriesLive = Layer.mergeAll(
  GetFleet.layerLive,
  ListOrganisations.layerLive,
  ListProjects.layerLive,
  ListUnits.layerLive,
  GetUnit.layerLive,
  ListRecipes.layerLive,
).pipe(Layer.provide(AllocoClient.layer));
