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
} from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Query, UiHttpApi } from "effect/ui";

import { panelApi } from "../api/apiBundle.ts";
import { batchedRead } from "../api/batchedRead.ts";
import { follows, live, polls } from "../api/follows.ts";
import { Problem, problemOf } from "../ui/problem.ts";

class AccountOrgNodeApi extends panelApi(
  HttpApi.make("alloco")
    .add(AuthGroup)
    .add(AccessGroup)
    .add(SystemGroup)
    .add(GatewayGroup)
    .add(HealthGroup)
    .add(CatalogGroup)
    .add(RuntimeGroup)
    .add(StorageGroup),
) {}

export class AccountOrgNodeClient extends Context.Service<
  AccountOrgNodeClient,
  HttpApiClient.ForApi<typeof AccountOrgNodeApi>
>()("panel/AccountOrgNodeClient") {
  static readonly layer = Layer.effect(AccountOrgNodeClient, HttpApiClient.make(AccountOrgNodeApi));
}

export const contract = { api: AccountOrgNodeApi, client: AccountOrgNodeClient } as const;

export const AccessHome = Schema.Union([Schema.Literal(Access.NODE_SCOPE), Ids.OrgId]);
export type AccessHome = typeof AccessHome.Type;

export class ListSessions extends UiHttpApi.QueryService<ListSessions>()("panel/ListSessions", {
  ...contract,
  group: "auth",
  endpoint: "listSessions",
  ...follows("access"),
}) {}

export class ListTokens extends UiHttpApi.QueryService<ListTokens>()("panel/ListTokens", {
  ...contract,
  group: "access",
  endpoint: "listTokens",
  ...follows("access"),
}) {}

export class ListRoles extends Query.Service<ListRoles>()("panel/ListRoles", {
  args: { home: AccessHome },
  success: Access.RoleList,
  error: Problem,
  ...follows("access"),
}) {
  static readonly layer = ListRoles.toLayer(
    Effect.map(AccountOrgNodeClient, ({ access }) => {
      const read = batchedRead({
        one: (home: AccessHome) =>
          home === Access.NODE_SCOPE
            ? access.listNodeRoles()
            : access.listRoles({ params: { orgId: home } }),
        many: (homes) =>
          Effect.map(access.getRoles({ query: { homes } }), ({ cursor, homes: listed }) =>
            listed.map(({ home, roles }) => [home, { cursor, roles }] as const),
          ),
      });
      return ({ home }) => read(home);
    }),
  );
}

export class ListInvites extends Query.Service<ListInvites>()("panel/ListInvites", {
  args: { home: AccessHome },
  success: Access.InviteList,
  error: Problem,
  ...follows("access", "invites"),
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
}

export class ListPeople extends UiHttpApi.QueryService<ListPeople>()("panel/ListPeople", {
  ...contract,
  group: "system",
  endpoint: "listPeople",
  ...follows("access"),
}) {}

export class GetNodeHealth extends UiHttpApi.QueryService<GetNodeHealth>()("panel/GetNodeHealth", {
  ...contract,
  group: "catalog",
  endpoint: "getNodeHealth",
  ...follows("node_health"),
}) {}

export class GetNodeStatus extends UiHttpApi.QueryService<GetNodeStatus>()("panel/GetNodeStatus", {
  ...contract,
  group: "health",
  endpoint: "nodeStatus",
  ...follows("node_health"),
  refetchInterval: polls(() => "30 seconds"),
}) {}

export class GetGateway extends UiHttpApi.QueryService<GetGateway>()("panel/GetGateway", {
  ...contract,
  group: "gateway",
  endpoint: "getGateway",
  ...follows("node_health"),
  refetchInterval: polls(() => "30 seconds"),
}) {}

export class GetDomainSettings extends UiHttpApi.QueryService<GetDomainSettings>()(
  "panel/GetDomainSettings",
  { ...contract, group: "gateway", endpoint: "getDomainSettings", ...follows("node_health") },
) {}

export class GetSystem extends UiHttpApi.QueryService<GetSystem>()("panel/GetSystem", {
  ...contract,
  group: "system",
  endpoint: "getSystem",
  ...follows("node_health"),
  refetchInterval: polls(() => "30 seconds"),
}) {}

export class GetNodeSettings extends UiHttpApi.QueryService<GetNodeSettings>()(
  "panel/GetNodeSettings",
  { ...contract, group: "system", endpoint: "getNodeSettings", ...follows("node_health") },
) {}

export class GetBuildSettings extends UiHttpApi.QueryService<GetBuildSettings>()(
  "panel/GetBuildSettings",
  { ...contract, group: "system", endpoint: "getBuildSettings", ...follows("node_health") },
) {}

export class GetStartSettings extends UiHttpApi.QueryService<GetStartSettings>()(
  "panel/GetStartSettings",
  { ...contract, group: "system", endpoint: "getStartSettings", ...follows("node_health") },
) {}

export class GetDockerHubCredential extends UiHttpApi.QueryService<GetDockerHubCredential>()(
  "panel/GetDockerHubCredential",
  { ...contract, group: "system", endpoint: "getDockerHubCredential", ...follows("node_health") },
) {}

export class ListSystemBackups extends UiHttpApi.QueryService<ListSystemBackups>()(
  "panel/ListSystemBackups",
  {
    ...contract,
    group: "system",
    endpoint: "listSystemBackups",
    ...follows("backup"),
    refetchInterval: polls(() => "30 seconds"),
  },
) {}

export class GetOffsiteBackups extends UiHttpApi.QueryService<GetOffsiteBackups>()(
  "panel/GetOffsiteBackups",
  { ...contract, group: "system", endpoint: "getOffsiteBackups", ...follows("node_health") },
) {}

export class GetMasterKey extends UiHttpApi.QueryService<GetMasterKey>()("panel/GetMasterKey", {
  ...contract,
  group: "system",
  endpoint: "getMasterKey",
  ...follows("master_key"),
}) {}

const UPDATING = "2 seconds";
const SETTLED = "30 seconds";

export class GetSystemUpdate extends UiHttpApi.QueryService<GetSystemUpdate>()(
  "panel/GetSystemUpdate",
  {
    ...contract,
    group: "system",
    endpoint: "getSystemUpdate",
    ...follows("node_health"),
    refetchInterval: polls(({ inProgress }) => (inProgress ? UPDATING : SETTLED)),
  },
) {}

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
