/** Combined `/v1` `HttpApi` aggregating every endpoint group under `api/`. */
import { HttpApi, HttpApiMiddleware, OpenApi } from "effect/http-api";

import { AccessGroup } from "./api/AccessGroup.ts";
import { AlertsGroup } from "./api/AlertsGroup.ts";
import { AuthGroup } from "./api/AuthGroup.ts";
import { BackupsGroup } from "./api/BackupsGroup.ts";
import { BuildsGroup } from "./api/BuildsGroup.ts";
import { CatalogGroup } from "./api/CatalogGroup.ts";
import { ConsoleGroup } from "./api/ConsoleGroup.ts";
import { FilesGroup } from "./api/FilesGroup.ts";
import { GatewayGroup } from "./api/GatewayGroup.ts";
import { HealthGroup } from "./api/HealthGroup.ts";
import { HistoryGroup } from "./api/HistoryGroup.ts";
import { OperationsGroup } from "./api/OperationsGroup.ts";
import { RuntimeGroup } from "./api/RuntimeGroup.ts";
import { StorageGroup } from "./api/StorageGroup.ts";
import { withStreams } from "./api/Streams.ts";
import { SystemGroup } from "./api/SystemGroup.ts";
import { Undeclared } from "./api/Undeclared.ts";

export {
  Authentication,
  CurrentPrincipal,
  type Principal,
  SESSION_COOKIE,
} from "./api/Authentication.ts";
export {
  Healthz,
  type NodeStatus,
  NodeStatusSnapshot,
  NotReady,
  Readiness,
  ReadinessCheck,
} from "./api/HealthGroup.ts";
export { Undeclared } from "./api/Undeclared.ts";
export {
  AccessGroup,
  AlertsGroup,
  AuthGroup,
  BackupsGroup,
  BuildsGroup,
  CatalogGroup,
  ConsoleGroup,
  FilesGroup,
  GatewayGroup,
  HealthGroup,
  HistoryGroup,
  OperationsGroup,
  RuntimeGroup,
  StorageGroup,
  SystemGroup,
};

export class Api extends HttpApi.make("alloco")
  .add(HealthGroup)
  .add(AuthGroup)
  .add(AccessGroup)
  .add(CatalogGroup)
  .add(StorageGroup)
  .add(RuntimeGroup)
  .add(OperationsGroup)
  .add(HistoryGroup)
  .add(AlertsGroup)
  .add(ConsoleGroup)
  .add(GatewayGroup)
  .add(FilesGroup)
  .add(BackupsGroup)
  .add(BuildsGroup)
  .add(SystemGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  // Reject undeclared fields on the wire to match the strict published schemas.
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" })
  .annotateMerge(OpenApi.annotations({ title: "alloco", transform: withStreams })) {}
