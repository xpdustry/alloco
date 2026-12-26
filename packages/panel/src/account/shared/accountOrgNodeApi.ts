import {
  Access,
  AccessGroup,
  AuthGroup,
  CatalogGroup,
  GatewayGroup,
  HealthGroup,
  Ids,
  RuntimeGroup,
  StorageGroup,
  System,
  SystemGroup,
  Undeclared,
} from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Query, UiHttpApi } from "effect/ui";

import { live, tracked } from "../../api/tracked.ts";
import { Problem, problemOf } from "../../ui/problem.ts";

class AccountOrgNodeApi extends HttpApi.make("alloco")
  .add(AuthGroup)
  .add(AccessGroup)
  .add(SystemGroup)
  .add(GatewayGroup)
  .add(HealthGroup)
  .add(CatalogGroup)
  .add(RuntimeGroup)
  .add(StorageGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

export class AccountOrgNodeClient extends Context.Service<
  AccountOrgNodeClient,
  HttpApiClient.ForApi<typeof AccountOrgNodeApi>
>()("panel/AccountOrgNodeClient") {
  static readonly layer = Layer.effect(AccountOrgNodeClient, HttpApiClient.make(AccountOrgNodeApi));
}

export const contract = { api: AccountOrgNodeApi, client: AccountOrgNodeClient } as const;

const idsOf = (resources: ReadonlyArray<{ readonly id: string }>) => resources.map(({ id }) => id);

export const AccessHome = Schema.Union([Schema.Literal(Access.NODE_SCOPE), Ids.OrgId]);
export type AccessHome = typeof AccessHome.Type;

export class ListPins extends UiHttpApi.QueryService<ListPins>()("panel/ListPins", {
  ...contract,
  group: "auth",
  endpoint: "listPins",
  ...live,
}) {
  static readonly layerLive = tracked(ListPins, {
    shape: "list",
    topics: ["pins"],
    ids: ({ projects }) => projects,
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListPins.layer));
}

export class ListSessions extends UiHttpApi.QueryService<ListSessions>()("panel/ListSessions", {
  ...contract,
  group: "auth",
  endpoint: "listSessions",
  ...live,
}) {
  static readonly layerLive = tracked(ListSessions, {
    shape: "list",
    topics: ["access"],
    ids: ({ sessions }) => idsOf(sessions),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListSessions.layer));
}

export class ListTokens extends UiHttpApi.QueryService<ListTokens>()("panel/ListTokens", {
  ...contract,
  group: "access",
  endpoint: "listTokens",
  ...live,
}) {
  static readonly layerLive = tracked(ListTokens, {
    shape: "list",
    topics: ["access"],
    ids: ({ tokens }) => idsOf(tokens),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListTokens.layer));
}

export class ListRoles extends Query.Service<ListRoles>()("panel/ListRoles", {
  args: { home: AccessHome },
  success: Access.RoleList,
  error: Problem,
  ...live,
}) {
  static readonly layer = ListRoles.toLayer(
    Effect.map(
      AccountOrgNodeClient,
      ({ access }) =>
        ({ home }) =>
          (home === Access.NODE_SCOPE
            ? access.listNodeRoles()
            : access.listRoles({ params: { orgId: home } })
          ).pipe(Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLive = tracked(ListRoles, {
    shape: "list",
    topics: ["access"],
    ids: ({ roles }, { home }) => [home, ...idsOf(roles)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListRoles.layer));
}

export class ListInvites extends Query.Service<ListInvites>()("panel/ListInvites", {
  args: { home: AccessHome },
  success: Access.InviteList,
  error: Problem,
  ...live,
}) {
  static readonly layer = ListInvites.toLayer(
    Effect.map(
      AccountOrgNodeClient,
      ({ access }) =>
        ({ home }) =>
          (home === Access.NODE_SCOPE
            ? access.listNodeInvites()
            : access.listInvites({ params: { orgId: home } })
          ).pipe(Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLive = tracked(ListInvites, {
    shape: "list",
    topics: ["access", "invites"],
    ids: ({ invites }, { home }) => [home, ...idsOf(invites)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListInvites.layer));
}

export class ListPeople extends UiHttpApi.QueryService<ListPeople>()("panel/ListPeople", {
  ...contract,
  group: "system",
  endpoint: "listPeople",
  ...live,
}) {
  static readonly layerLive = tracked(ListPeople, {
    shape: "list",
    topics: ["access"],
    ids: ({ people }) => idsOf(people),
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListPeople.layer));
}

const NODE_TOPICS = {
  shape: "list",
  topics: ["node_health"],
  ids: () => [],
  cursor: () => null,
} as const;

const NODE_SNAPSHOT = {
  ...NODE_TOPICS,
  cursor: ({ cursor }: { readonly cursor: string }) => cursor,
} as const;

const POLLED = { ...live, refetchInterval: "30 seconds" } as const;

export class GetNodeHealth extends UiHttpApi.QueryService<GetNodeHealth>()("panel/GetNodeHealth", {
  ...contract,
  group: "catalog",
  endpoint: "getNodeHealth",
  ...live,
}) {
  static readonly layerLive = tracked(GetNodeHealth, NODE_SNAPSHOT).pipe(
    Layer.provide(GetNodeHealth.layer),
  );
}

export class GetLiveness extends UiHttpApi.QueryService<GetLiveness>()("panel/GetLiveness", {
  ...contract,
  group: "health",
  endpoint: "live",
  ...live,
  refetchInterval: "30 seconds",
}) {
  static readonly layerPolled = GetLiveness.layer.pipe(Layer.provide(AccountOrgNodeClient.layer));
}

export class GetNodeStatus extends UiHttpApi.QueryService<GetNodeStatus>()("panel/GetNodeStatus", {
  ...contract,
  group: "health",
  endpoint: "nodeStatus",
  ...POLLED,
}) {
  static readonly layerLive = tracked(GetNodeStatus, NODE_SNAPSHOT).pipe(
    Layer.provide(GetNodeStatus.layer),
  );
}

export class GetGateway extends UiHttpApi.QueryService<GetGateway>()("panel/GetGateway", {
  ...contract,
  group: "gateway",
  endpoint: "getGateway",
  ...POLLED,
}) {
  static readonly layerLive = tracked(GetGateway, NODE_TOPICS).pipe(
    Layer.provide(GetGateway.layer),
  );
}

export class GetDomainSettings extends UiHttpApi.QueryService<GetDomainSettings>()(
  "panel/GetDomainSettings",
  { ...contract, group: "gateway", endpoint: "getDomainSettings", ...live },
) {
  static readonly layerLive = tracked(GetDomainSettings, NODE_TOPICS).pipe(
    Layer.provide(GetDomainSettings.layer),
  );
}

export class GetSystem extends UiHttpApi.QueryService<GetSystem>()("panel/GetSystem", {
  ...contract,
  group: "system",
  endpoint: "getSystem",
  ...POLLED,
}) {
  static readonly layerLive = tracked(GetSystem, NODE_TOPICS).pipe(Layer.provide(GetSystem.layer));
}

export class GetNodeSettings extends UiHttpApi.QueryService<GetNodeSettings>()(
  "panel/GetNodeSettings",
  { ...contract, group: "system", endpoint: "getNodeSettings", ...live },
) {
  static readonly layerLive = tracked(GetNodeSettings, NODE_TOPICS).pipe(
    Layer.provide(GetNodeSettings.layer),
  );
}

export class GetBuildSettings extends UiHttpApi.QueryService<GetBuildSettings>()(
  "panel/GetBuildSettings",
  { ...contract, group: "system", endpoint: "getBuildSettings", ...live },
) {
  static readonly layerLive = tracked(GetBuildSettings, NODE_TOPICS).pipe(
    Layer.provide(GetBuildSettings.layer),
  );
}

export class GetStartSettings extends UiHttpApi.QueryService<GetStartSettings>()(
  "panel/GetStartSettings",
  { ...contract, group: "system", endpoint: "getStartSettings", ...live },
) {
  static readonly layerLive = tracked(GetStartSettings, NODE_TOPICS).pipe(
    Layer.provide(GetStartSettings.layer),
  );
}

export class GetDockerHubCredential extends UiHttpApi.QueryService<GetDockerHubCredential>()(
  "panel/GetDockerHubCredential",
  { ...contract, group: "system", endpoint: "getDockerHubCredential", ...live },
) {
  static readonly layerLive = tracked(GetDockerHubCredential, NODE_TOPICS).pipe(
    Layer.provide(GetDockerHubCredential.layer),
  );
}

export class ListSystemBackups extends UiHttpApi.QueryService<ListSystemBackups>()(
  "panel/ListSystemBackups",
  { ...contract, group: "system", endpoint: "listSystemBackups", ...POLLED },
) {
  static readonly layerLive = tracked(ListSystemBackups, {
    shape: "list",
    topics: ["backup"],
    ids: ({ backups }) => idsOf(backups),
    cursor: () => null,
  }).pipe(Layer.provide(ListSystemBackups.layer));
}

export class GetOffsiteBackups extends UiHttpApi.QueryService<GetOffsiteBackups>()(
  "panel/GetOffsiteBackups",
  { ...contract, group: "system", endpoint: "getOffsiteBackups", ...live },
) {
  static readonly layerLive = tracked(GetOffsiteBackups, NODE_TOPICS).pipe(
    Layer.provide(GetOffsiteBackups.layer),
  );
}

export class GetMasterKey extends UiHttpApi.QueryService<GetMasterKey>()("panel/GetMasterKey", {
  ...contract,
  group: "system",
  endpoint: "getMasterKey",
  ...live,
}) {
  static readonly layerLive = tracked(GetMasterKey, {
    ...NODE_TOPICS,
    topics: ["master_key"],
  }).pipe(Layer.provide(GetMasterKey.layer));
}

const UPDATING = "2 seconds";
const SETTLED = "30 seconds";

export class GetSystemUpdate extends UiHttpApi.QueryService<GetSystemUpdate>()(
  "panel/GetSystemUpdate",
  {
    ...contract,
    group: "system",
    endpoint: "getSystemUpdate",
    ...live,
    refetchInterval: (result) =>
      AsyncResult.isSuccess(result) && !result.value.inProgress ? SETTLED : UPDATING,
  },
) {
  static readonly layerLive = tracked(GetSystemUpdate, NODE_TOPICS).pipe(
    Layer.provide(GetSystemUpdate.layer),
  );
}

const LOG_PAGE = 100;

export class ReadSystemLogs extends Query.InfiniteService<ReadSystemLogs>()(
  "panel/ReadSystemLogs",
  {
    args: { levels: Schema.NonEmptyArray(System.SystemLogLevel), search: Schema.String },
    page: System.SystemLogsResponse,
    items: ({ entries }) => entries,
    key: ({ raw }) => raw,
    error: Problem,
    cursor: System.SystemLogCursor,
    next: ({ nextCursor }) => Option.fromNullishOr(nextCursor),
    staleTime: "1 minute",
    refetchOnVisibility: false,
  },
) {
  static readonly layer = ReadSystemLogs.toLayer(
    Effect.map(
      AccountOrgNodeClient,
      ({ system }) =>
        ({ levels, search }, cursor) =>
          system
            .readSystemLogs({
              query: {
                limit: LOG_PAGE,
                ...(levels.length === System.SystemLogLevel.literals.length ? {} : { levels }),
                ...(Str.isEmpty(search) ? {} : { search }),
                ...Option.match(cursor, { onNone: () => ({}), onSome: (before) => ({ before }) }),
              },
            })
            .pipe(Effect.mapError(problemOf)),
    ),
  );
}

export class PreviewInvite extends UiHttpApi.QueryService<PreviewInvite>()("panel/PreviewInvite", {
  ...contract,
  group: "auth",
  endpoint: "previewInvite",
  ...live,
}) {}
