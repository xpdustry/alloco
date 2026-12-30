import {
  Access,
  AccessGroup,
  Catalog,
  CatalogGroup,
  Gateway,
  GatewayGroup,
  Ids,
  OperationsGroup,
  Runtime,
  RuntimeGroup,
  StorageGroup,
} from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import { HttpApi, HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Query, UiHttpApi } from "effect/ui";

import { Problem, problemOf } from "../ui/problem.ts";
import { lastingLayer, panelApi } from "./apiBundle.ts";
import { batched, batchedRead, inHundreds } from "./batchedRead.ts";
import { follows, followsUnit, live, polls } from "./follows.ts";
import { ListRecipes } from "./queries.ts";
import { retainedQueryValue } from "./retainedQueryValue.ts";
import { GetMe } from "./session.ts";

class SharedApi extends panelApi(
  HttpApi.make("alloco")
    .add(AccessGroup)
    .add(CatalogGroup)
    .add(GatewayGroup)
    .add(OperationsGroup)
    .add(RuntimeGroup)
    .add(StorageGroup),
) {}

export class SharedClient extends Context.Service<
  SharedClient,
  HttpApiClient.ForApi<typeof SharedApi>
>()("panel/SharedClient") {
  static readonly layer = Layer.effect(SharedClient, HttpApiClient.make(SharedApi));
}

const contract = { api: SharedApi, client: SharedClient } as const;

const AnsweredCheck = Schema.Struct({
  check: Access.Check,
  decision: Access.CapabilityDecision,
});

/** Sends the checks that several components ask for at once together, each check once. */
const makeDecide = Effect.map(SharedClient, ({ access }) =>
  batched<ReadonlyArray<Access.Check>, ReadonlyArray<typeof AnsweredCheck.Type>>(
    Effect.fnUntraced(function* (asked) {
      const decided = yield* inHundreds(Arr.dedupe(asked.flatMap(({ query }) => query)), (checks) =>
        Effect.map(access.check({ payload: { checks } }), ({ decisions }) =>
          Arr.zipWith(checks, decisions, (check, decision) => [check, decision] as const),
        ),
      );
      for (const { query, answer } of asked) {
        const answers = query.flatMap((check) =>
          Option.match(HashMap.get(decided, check), {
            onNone: () => [],
            onSome: (result) => [Result.map(result, (decision) => ({ check, decision }))],
          }),
        );
        answer(
          Result.match(Result.all(answers), { onFailure: Exit.fail, onSuccess: Exit.succeed }),
        );
      }
    }),
  ),
);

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
      makeDecide,
      (decide) =>
        ({ checks }) =>
          Effect.map(decide(checks), (answers) => ({ answers })),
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

export class GetOrganisationUsage extends Query.Service<GetOrganisationUsage>()(
  "panel/GetOrganisationUsage",
  {
    args: { params: Schema.Struct({ orgId: Ids.OrgId }) },
    success: Runtime.OrganisationUsageSnapshot,
    error: Problem,
    ...follows("organisation", "unit", "volume", "build"),
  },
) {
  static readonly layer = GetOrganisationUsage.toLayer(
    Effect.map(SharedClient, ({ runtime }) => {
      const read = batchedRead({
        one: (orgId: Ids.OrgId) => runtime.getOrganisationUsage({ params: { orgId } }),
        many: (orgIds) =>
          Effect.map(runtime.getOrganisationUsages({ query: { orgIds } }), ({ cursor, usages }) =>
            usages.map((usage) => [usage.organisationId, { cursor, usage }] as const),
          ),
      });
      return ({ params: { orgId } }) => read(orgId);
    }),
  );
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

/** The ports of every server in a project whose network the person may read. */
export class ListProjectPorts extends Query.Service<ListProjectPorts>()("panel/ListProjectPorts", {
  args: { params: Schema.Struct({ projectId: Ids.ProjectId }) },
  success: Catalog.PortList,
  error: Problem,
  ...follows("port", "unit_settings"),
}) {
  static readonly layer = ListProjectPorts.toLayer(
    Effect.map(SharedClient, ({ catalog }) => {
      const read = batchedRead({
        one: (projectId: Ids.ProjectId) => catalog.listProjectPorts({ params: { projectId } }),
        many: (projectIds) =>
          Effect.map(catalog.getPorts({ query: { projectIds } }), ({ cursor, projects }) =>
            projects.map(({ projectId, ports }) => [projectId, { cursor, ports }] as const),
          ),
      });
      return ({ params: { projectId } }) => read(projectId);
    }),
  );
  static readonly layerLive = ListProjectPorts.layer.pipe(Layer.provide(SharedClient.layer));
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

export class ListVolumes extends Query.Service<ListVolumes>()("panel/ListVolumes", {
  args: { params: Schema.Struct({ projectId: Ids.ProjectId }) },
  success: Runtime.VolumeList,
  error: Problem,
  ...follows("volume", "unit_settings"),
}) {
  static readonly layer = ListVolumes.toLayer(
    Effect.map(SharedClient, ({ storage }) => {
      const read = batchedRead({
        one: (projectId: Ids.ProjectId) => storage.listVolumes({ params: { projectId } }),
        many: (projectIds) =>
          Effect.map(storage.getVolumes({ query: { projectIds } }), ({ cursor, projects }) =>
            projects.map(({ projectId, volumes }) => [projectId, { cursor, volumes }] as const),
          ),
      });
      return ({ params: { projectId } }) => read(projectId);
    }),
  );
  static readonly layerLive = ListVolumes.layer.pipe(Layer.provide(SharedClient.layer));
}

export class GetVolumeUsage extends Query.Service<GetVolumeUsage>()("panel/GetVolumeUsage", {
  args: { params: Schema.Struct({ volumeId: Ids.VolumeId }) },
  success: Runtime.VolumeUsageSnapshot,
  error: Problem,
  ...follows("volume"),
  refetchInterval: polls(() => "1 minute"),
}) {
  static readonly layer = GetVolumeUsage.toLayer(
    Effect.map(SharedClient, ({ storage }) => {
      const read = batchedRead({
        one: (volumeId: Ids.VolumeId) => storage.getVolumeUsage({ params: { volumeId } }),
        many: (volumeIds) =>
          Effect.map(storage.getVolumeUsages({ query: { volumeIds } }), ({ cursor, usages }) =>
            usages.map((usage) => [usage.volumeId, { cursor, usage }] as const),
          ),
      });
      return ({ params: { volumeId } }) => read(volumeId);
    }),
  );
  static readonly layerLive = GetVolumeUsage.layer.pipe(Layer.provide(SharedClient.layer));
}

export class ListIntegrations extends Query.Service<ListIntegrations>()("panel/ListIntegrations", {
  args: { params: Schema.Struct({ orgId: Ids.OrgId }) },
  success: Gateway.IntegrationList,
  error: Problem,
  ...follows("integration"),
}) {
  static readonly layer = ListIntegrations.toLayer(
    Effect.map(SharedClient, ({ gateway }) => {
      const read = batchedRead({
        one: (orgId: Ids.OrgId) => gateway.listIntegrations({ params: { orgId } }),
        many: (orgIds) =>
          Effect.map(gateway.getIntegrations({ query: { orgIds } }), ({ cursor, organisations }) =>
            organisations.map(
              ({ organisationId, integrations }) =>
                [organisationId, { cursor, integrations }] as const,
            ),
          ),
      });
      return ({ params: { orgId } }) => read(orgId);
    }),
  );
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
  static readonly layerLasting = lastingLayer(SetRecipePolicy, SetRecipePolicy.layer, () => ({
    done: "Recipe policy saved",
    refused: "Could not save the recipe policy",
  })).pipe(Layer.provide(SharedClient.layer));
}
