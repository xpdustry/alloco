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
import { commonCursor } from "./CursorGate.ts";
import { CursorSync } from "./CursorSync.ts";
import { lasting } from "./Mutations.ts";
import { ListOrganisations, ListRecipes } from "./queries.ts";
import { retainedQueryValue } from "./retainedQueryValue.ts";
import { live, tracked } from "./tracked.ts";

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

const idsOf = (resources: ReadonlyArray<{ readonly id: string }>) => resources.map(({ id }) => id);

const CHECKS_PER_REQUEST = 100;

const AnsweredCheck = Schema.Struct({
  check: Access.Check,
  decision: Access.CapabilityDecision,
});

export class CheckAccess extends Query.Service<CheckAccess>()("panel/CheckAccess", {
  args: { checks: Schema.Array(Access.Check) },
  success: Schema.Struct({
    cursor: Schema.NullOr(Schema.String),
    answers: Schema.Array(AnsweredCheck),
  }),
  error: Problem,
  ...live,
}) {
  static readonly layer = CheckAccess.toLayer(
    Effect.map(
      SharedClient,
      ({ access }) =>
        ({ checks }) =>
          Effect.forEach(
            Arr.chunksOf(checks, CHECKS_PER_REQUEST),
            (batch) =>
              Effect.map(access.check({ payload: { checks: batch } }), ({ cursor, decisions }) => ({
                cursor,
                answers: Arr.zipWith(batch, decisions, (check, decision) => ({ check, decision })),
              })),
            { concurrency: 2 },
          ).pipe(
            Effect.mapBoth({
              onFailure: problemOf,
              onSuccess: (batches) => ({
                cursor: commonCursor(batches.map(({ cursor }) => cursor)),
                answers: batches.flatMap(({ answers }) => answers),
              }),
            }),
          ),
    ),
  );
  static readonly layerLive = tracked(CheckAccess, {
    shape: "list",
    topics: ["access", "organisation", "integration"],
    ids: () => [],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(CheckAccess.layer), Layer.provide(SharedClient.layer));
}

export const decisionsOf = (read: Query.Result<typeof CheckAccess>) =>
  retainedQueryValue(read)?.answers.map(({ decision }) => decision);

export class ListMemberships extends UiHttpApi.QueryService<ListMemberships>()(
  "panel/ListMemberships",
  { ...contract, group: "access", endpoint: "listMemberships", ...live },
) {
  static readonly layerLive = tracked(ListMemberships, {
    shape: "list",
    topics: ["access"],
    ids: ({ memberships }) => idsOf(memberships),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListMemberships.layer), Layer.provide(SharedClient.layer));
}

export class ListShares extends UiHttpApi.QueryService<ListShares>()("panel/ListShares", {
  ...contract,
  group: "access",
  endpoint: "listShares",
  ...live,
}) {
  static readonly layerLive = tracked(ListShares, {
    shape: "list",
    topics: ["access"],
    ids: ({ incoming, outgoing }) => idsOf([...incoming, ...outgoing]),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListShares.layer), Layer.provide(SharedClient.layer));
}

export class GetOrganisation extends UiHttpApi.QueryService<GetOrganisation>()(
  "panel/GetOrganisation",
  { ...contract, group: "access", endpoint: "getOrganisation", ...live },
) {
  static readonly layerLive = tracked(GetOrganisation, {
    shape: "one",
    topics: ["organisation", "port"],
    ids: ({ organisation }) => [organisation.id, ...idsOf(organisation.portRanges)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetOrganisation.layer), Layer.provide(SharedClient.layer));
}

export class GetOrganisationUsage extends UiHttpApi.QueryService<GetOrganisationUsage>()(
  "panel/GetOrganisationUsage",
  { ...contract, group: "runtime", endpoint: "getOrganisationUsage", ...live },
) {
  static readonly layerLive = tracked(GetOrganisationUsage, {
    shape: "list",
    topics: ["organisation", "unit", "volume", "build"],
    ids: (_, { params }) => [params.orgId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetOrganisationUsage.layer), Layer.provide(SharedClient.layer));
}

export class GetProject extends UiHttpApi.QueryService<GetProject>()("panel/GetProject", {
  ...contract,
  group: "catalog",
  endpoint: "getProject",
  ...live,
}) {
  static readonly layerLive = tracked(GetProject, {
    shape: "one",
    topics: ["project"],
    ids: (_, { params }) => [params.projectId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetProject.layer), Layer.provide(SharedClient.layer));
}

export class ListPorts extends UiHttpApi.QueryService<ListPorts>()("panel/ListPorts", {
  ...contract,
  group: "catalog",
  endpoint: "listPorts",
  ...live,
}) {
  static readonly layerLive = tracked(ListPorts, {
    shape: "partition",
    topics: ["port", "unit"],
    ids: ({ ports }, { params }) => [params.unitId, ...idsOf(ports)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListPorts.layer), Layer.provide(SharedClient.layer));
}

export class GetNodeIdentity extends UiHttpApi.QueryService<GetNodeIdentity>()(
  "panel/GetNodeIdentity",
  { ...contract, group: "catalog", endpoint: "getNode", ...live },
) {
  static readonly layerLive = tracked(GetNodeIdentity, {
    shape: "list",
    topics: ["node_health"],
    ids: () => [],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetNodeIdentity.layer), Layer.provide(SharedClient.layer));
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
  ...live,
}) {
  static readonly layerLive = tracked(ListVolumes, {
    shape: "partition",
    topics: ["volume", "unit"],
    ids: ({ volumes }, { params }) => [params.projectId, ...idsOf(volumes)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListVolumes.layer), Layer.provide(SharedClient.layer));
}

export class GetVolumeUsage extends UiHttpApi.QueryService<GetVolumeUsage>()(
  "panel/GetVolumeUsage",
  {
    ...contract,
    group: "storage",
    endpoint: "getVolumeUsage",
    ...live,
    refetchInterval: "1 minute",
  },
) {
  static readonly layerLive = tracked(GetVolumeUsage, {
    shape: "one",
    topics: ["volume"],
    ids: (_, { params }) => [params.volumeId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetVolumeUsage.layer), Layer.provide(SharedClient.layer));
}

export class ListIntegrations extends UiHttpApi.QueryService<ListIntegrations>()(
  "panel/ListIntegrations",
  { ...contract, group: "gateway", endpoint: "listIntegrations", ...live },
) {
  static readonly layerLive = tracked(ListIntegrations, {
    shape: "partition",
    topics: ["integration"],
    ids: ({ integrations }, { params }) => [params.orgId, ...idsOf(integrations)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListIntegrations.layer), Layer.provide(SharedClient.layer));
}

export class GetOrgDomainVerification extends UiHttpApi.QueryService<GetOrgDomainVerification>()(
  "panel/GetOrgDomainVerification",
  { ...contract, group: "gateway", endpoint: "getOrgDomainVerification", ...live },
) {
  static readonly layerLive = tracked(GetOrgDomainVerification, {
    shape: "one",
    topics: ["organisation", "domain"],
    ids: ({ organisationId }) => [organisationId],
    cursor: () => null,
  }).pipe(Layer.provide(GetOrgDomainVerification.layer), Layer.provide(SharedClient.layer));
}

const OPERATION_POLL = "2 seconds";

export class GetOperation extends UiHttpApi.QueryService<GetOperation>()("panel/GetOperation", {
  ...contract,
  group: "operations",
  endpoint: "getOperation",
  ...live,
  refetchInterval: (result) =>
    result._tag === "Success" && result.value.operation.finishedAt === null
      ? OPERATION_POLL
      : undefined,
}) {
  static readonly layerLive = tracked(GetOperation, {
    shape: "one",
    topics: ["operation"],
    ids: (_, { params }) => [params.operationId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetOperation.layer), Layer.provide(SharedClient.layer));
}

export class GetRecipe extends UiHttpApi.QueryService<GetRecipe>()("panel/GetRecipe", {
  ...contract,
  group: "catalog",
  endpoint: "getRecipe",
  ...live,
}) {
  static readonly layerLive = tracked(GetRecipe, {
    shape: "one",
    topics: ["recipe"],
    ids: (_, { params }) => [params.recipeId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetRecipe.layer), Layer.provide(SharedClient.layer));
}

export class GetRecipeRevision extends UiHttpApi.QueryService<GetRecipeRevision>()(
  "panel/GetRecipeRevision",
  { ...contract, group: "catalog", endpoint: "getRecipeRevision", ...live },
) {
  static readonly layerLive = tracked(GetRecipeRevision, {
    shape: "one",
    topics: ["recipe"],
    ids: (_, { params }) => [params.recipeId, params.revisionId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetRecipeRevision.layer), Layer.provide(SharedClient.layer));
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
    ...live,
  },
) {
  static readonly layerLive = ListRecipeRevisions.toLayer(
    Effect.gen(function* () {
      const client = yield* SharedClient;
      const sync = yield* CursorSync;
      return (args, before) => {
        const { recipeId } = args;
        return sync.track(
          {
            shape: "partition",
            group: ListRecipeRevisions.key,
            topics: ["recipe"],
            asked: [recipeId],
            ids: ({ revisions }) => [recipeId, ...idsOf(revisions)],
            cursor: ({ cursor }) => cursor,
            key: `${ListRecipeRevisions.key}/${recipeId}/${Option.getOrElse(before, () => "")}`,
            target: ListRecipeRevisions.entry(args),
          },
          client.catalog
            .listRecipeRevisions({
              params: { recipeId },
              query: {
                limit: REVISIONS_PER_PAGE,
                ...(Option.isSome(before) ? { before: before.value } : {}),
              },
            })
            .pipe(Effect.mapError(problemOf)),
        );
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
    invalidates: ({ params }) => [
      ListOrganisations,
      ListRecipes,
      GetOrganisation.entry({ params }),
    ],
  },
) {
  static readonly layerLasting = lasting(SetRecipePolicy, () => ({
    done: "Recipe policy saved",
    refused: "Could not save the recipe policy",
  })).pipe(Layer.provide(SetRecipePolicy.layer), Layer.provide(SharedClient.layer));
}
