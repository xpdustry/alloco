import {
  Access,
  AccessGroup,
  Catalog,
  CatalogGroup,
  GatewayGroup,
  Ids,
  OperationsGroup,
  RuntimeGroup,
  StorageGroup,
  Undeclared,
} from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Query, UiHttpApi } from "effect/ui";

import { Problem, problemOf } from "../ui/problem.ts";
import { follows, followsUnit, live, polls } from "./follows.ts";
import { lasting } from "./Mutations.ts";
import { ListRecipes } from "./queries.ts";
import { retainedQueryValue } from "./retainedQueryValue.ts";
import { GetMe } from "./session.ts";

class SharedApi extends HttpApi.make("alloco")
  .add(AccessGroup)
  .add(CatalogGroup)
  .add(GatewayGroup)
  .add(OperationsGroup)
  .add(RuntimeGroup)
  .add(StorageGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

export class SharedClient extends Context.Service<
  SharedClient,
  HttpApiClient.ForApi<typeof SharedApi>
>()("panel/SharedClient") {
  static readonly layer = Layer.effect(SharedClient, HttpApiClient.make(SharedApi));
}

const contract = { api: SharedApi, client: SharedClient } as const;

const CHECKS_PER_REQUEST = 100;

const AnsweredCheck = Schema.Struct({
  check: Access.Check,
  decision: Access.CapabilityDecision,
});

export class CheckAccess extends Query.Service<CheckAccess>()("panel/CheckAccess", {
  args: { checks: Schema.Array(Access.Check) },
  success: Schema.Struct({
    answers: Schema.Array(AnsweredCheck),
  }),
  error: Problem,
  ...follows("access", "organisation", "integration"),
}) {
  static readonly layer = CheckAccess.toLayer(
    Effect.map(
      SharedClient,
      ({ access }) =>
        ({ checks }) =>
          Effect.forEach(
            Arr.chunksOf(checks, CHECKS_PER_REQUEST),
            (batch) =>
              Effect.map(access.check({ payload: { checks: batch } }), ({ decisions }) => ({
                answers: Arr.zipWith(batch, decisions, (check, decision) => ({ check, decision })),
              })),
            { concurrency: 2 },
          ).pipe(
            Effect.mapBoth({
              onFailure: problemOf,
              onSuccess: (batches) => ({
                answers: batches.flatMap(({ answers }) => answers),
              }),
            }),
          ),
    ),
  );
  static readonly layerLive = CheckAccess.layer.pipe(Layer.provide(SharedClient.layer));
}

export const decisionsOf = (read: Query.Result<typeof CheckAccess>) =>
  retainedQueryValue(read)?.answers.map(({ decision }) => decision);

export class ListMemberships extends UiHttpApi.QueryService<ListMemberships>()(
  "panel/ListMemberships",
  { ...contract, group: "access", endpoint: "listMemberships", ...follows("access") },
) {
  static readonly layerLive = ListMemberships.layer.pipe(Layer.provide(SharedClient.layer));
}

export class ListShares extends UiHttpApi.QueryService<ListShares>()("panel/ListShares", {
  ...contract,
  group: "access",
  endpoint: "listShares",
  ...follows("access"),
}) {
  static readonly layerLive = ListShares.layer.pipe(Layer.provide(SharedClient.layer));
}

export class GetOrganisation extends UiHttpApi.QueryService<GetOrganisation>()(
  "panel/GetOrganisation",
  { ...contract, group: "access", endpoint: "getOrganisation", ...follows("organisation", "port") },
) {
  static readonly layerLive = GetOrganisation.layer.pipe(Layer.provide(SharedClient.layer));
}

export class GetOrganisationUsage extends UiHttpApi.QueryService<GetOrganisationUsage>()(
  "panel/GetOrganisationUsage",
  {
    ...contract,
    group: "runtime",
    endpoint: "getOrganisationUsage",
    ...follows("organisation", "unit", "volume", "build"),
  },
) {
  static readonly layerLive = GetOrganisationUsage.layer.pipe(Layer.provide(SharedClient.layer));
}

export class GetProject extends UiHttpApi.QueryService<GetProject>()("panel/GetProject", {
  ...contract,
  group: "catalog",
  endpoint: "getProject",
  ...follows("project"),
}) {
  static readonly layerLive = GetProject.layer.pipe(Layer.provide(SharedClient.layer));
}

export class ListPorts extends UiHttpApi.QueryService<ListPorts>()("panel/ListPorts", {
  ...contract,
  group: "catalog",
  endpoint: "listPorts",
  ...followsUnit("port", "unit_settings"),
}) {
  static readonly layerLive = ListPorts.layer.pipe(Layer.provide(SharedClient.layer));
}

export class GetNodeIdentity extends UiHttpApi.QueryService<GetNodeIdentity>()(
  "panel/GetNodeIdentity",
  { ...contract, group: "catalog", endpoint: "getNode", ...follows("node_identity") },
) {
  static readonly layerLive = GetNodeIdentity.layer.pipe(Layer.provide(SharedClient.layer));
}

export class ResolveLink extends UiHttpApi.QueryService<ResolveLink>()("panel/ResolveLink", {
  ...contract,
  group: "catalog",
  endpoint: "resolveLink",
  ...live,
}) {
  static readonly layerShared = ResolveLink.layer.pipe(Layer.provide(SharedClient.layer));
}

export class ListVolumes extends UiHttpApi.QueryService<ListVolumes>()("panel/ListVolumes", {
  ...contract,
  group: "storage",
  endpoint: "listVolumes",
  ...follows("volume", "unit_settings"),
}) {
  static readonly layerLive = ListVolumes.layer.pipe(Layer.provide(SharedClient.layer));
}

export class GetVolumeUsage extends UiHttpApi.QueryService<GetVolumeUsage>()(
  "panel/GetVolumeUsage",
  {
    ...contract,
    group: "storage",
    endpoint: "getVolumeUsage",
    ...follows("volume"),
    refetchInterval: polls(() => "1 minute"),
  },
) {
  static readonly layerLive = GetVolumeUsage.layer.pipe(Layer.provide(SharedClient.layer));
}

export class ListIntegrations extends UiHttpApi.QueryService<ListIntegrations>()(
  "panel/ListIntegrations",
  { ...contract, group: "gateway", endpoint: "listIntegrations", ...follows("integration") },
) {
  static readonly layerLive = ListIntegrations.layer.pipe(Layer.provide(SharedClient.layer));
}

export class GetOrgDomainVerification extends UiHttpApi.QueryService<GetOrgDomainVerification>()(
  "panel/GetOrgDomainVerification",
  {
    ...contract,
    group: "gateway",
    endpoint: "getOrgDomainVerification",
    ...follows("organisation", "domain"),
  },
) {
  static readonly layerLive = GetOrgDomainVerification.layer.pipe(
    Layer.provide(SharedClient.layer),
  );
}

const OPERATION_POLL = "2 seconds";

export class GetOperation extends UiHttpApi.QueryService<GetOperation>()("panel/GetOperation", {
  ...contract,
  group: "operations",
  endpoint: "getOperation",
  ...follows("operation"),
  refetchInterval: polls(({ operation }) =>
    operation.finishedAt === null ? OPERATION_POLL : undefined,
  ),
}) {
  static readonly layerLive = GetOperation.layer.pipe(Layer.provide(SharedClient.layer));
}

export class GetRecipe extends UiHttpApi.QueryService<GetRecipe>()("panel/GetRecipe", {
  ...contract,
  group: "catalog",
  endpoint: "getRecipe",
  ...follows("recipe"),
}) {
  static readonly layerLive = GetRecipe.layer.pipe(Layer.provide(SharedClient.layer));
}

export class GetRecipeRevision extends UiHttpApi.QueryService<GetRecipeRevision>()(
  "panel/GetRecipeRevision",
  { ...contract, group: "catalog", endpoint: "getRecipeRevision", ...follows("recipe") },
) {
  static readonly layerLive = GetRecipeRevision.layer.pipe(Layer.provide(SharedClient.layer));
}

const REVISIONS_PER_PAGE = 25;

export class ListRecipeRevisions extends Query.InfiniteService<ListRecipeRevisions>()(
  "panel/ListRecipeRevisions",
  {
    args: { recipeId: Ids.RecipeId },
    page: Schema.toType(Catalog.RecipeRevisionList),
    items: (page) => page.revisions,
    key: (revision) => revision.id,
    error: Problem,
    cursor: Ids.RecipeRevisionId,
    next: ({ nextBefore }) => Option.fromNullishOr(nextBefore),
    ...follows("recipe"),
  },
) {
  static readonly layerLive = ListRecipeRevisions.toLayer(
    Effect.gen(function* () {
      const client = yield* SharedClient;
      return (args, before) => {
        const { recipeId } = args;
        return client.catalog
          .listRecipeRevisions({
            params: { recipeId },
            query: {
              limit: REVISIONS_PER_PAGE,
              ...(Option.isSome(before) ? { before: before.value } : {}),
            },
          })
          .pipe(Effect.mapError(problemOf));
      };
    }),
  ).pipe(Layer.provide(SharedClient.layer));
}

export class SetRecipePolicy extends UiHttpApi.CommandService<SetRecipePolicy>()(
  "panel/SetRecipePolicy",
  {
    ...contract,
    group: "access",
    endpoint: "setRecipePolicy",
    invalidates: ({ params }) => [GetMe, ListRecipes, GetOrganisation.entry({ params })],
  },
) {
  static readonly layerLasting = lasting(SetRecipePolicy, () => ({
    done: "Recipe policy saved",
    refused: "Could not save the recipe policy",
  })).pipe(Layer.provide(SetRecipePolicy.layer), Layer.provide(SharedClient.layer));
}
