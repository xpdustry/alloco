import { Api } from "@alloco/contract";
import { FindMyWay } from "effect/http";
import { HttpApiBuilder, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";

import * as AlertQueries from "#ops/AlertQueries.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as HistoryQueries from "#ops/HistoryQueries.ts";
import * as OperationQueries from "#ops/OperationQueries.ts";
import * as TokenExpiry from "#ops/TokenExpiry.ts";
import * as ConsoleSends from "#units/ConsoleSends.ts";
import * as RunHistory from "#units/RunHistory.ts";
import * as UnitExec from "#units/UnitExec.ts";

import * as AccessHandlers from "./AccessHandlers.ts";
import * as AlertsHandlers from "./AlertsHandlers.ts";
import * as AuthHandlers from "./AuthHandlers.ts";
import * as BackupsHandlers from "./BackupsHandlers.ts";
import * as BodyLimits from "./BodyLimits.ts";
import * as BuildsHandlers from "./BuildsHandlers.ts";
import * as CatalogHandlers from "./CatalogHandlers.ts";
import * as ConsoleHandlers from "./ConsoleHandlers.ts";
import * as ConsoleStream from "./ConsoleStream.ts";
import * as EventsStream from "./EventsStream.ts";
import * as FilesHandlers from "./FilesHandlers.ts";
import * as ForwardStream from "./ForwardStream.ts";
import * as GatewayHandlers from "./GatewayHandlers.ts";
import * as HealthHandlers from "./HealthHandlers.ts";
import * as HistoryHandlers from "./HistoryHandlers.ts";
import * as Security from "./HttpSecurity.ts";
import * as ModsHandlers from "./ModsHandlers.ts";
import * as OperationsHandlers from "./OperationsHandlers.ts";
import * as PanelAssets from "./PanelAssets.ts";
import * as Authentication from "./RequestAuthentication.ts";
import * as RuntimeHandlers from "./RuntimeHandlers.ts";
import * as StorageHandlers from "./StorageHandlers.ts";
import * as SystemHandlers from "./SystemHandlers.ts";
import * as Undeclared from "./UndeclaredFields.ts";

/**
 * How every server serves the router. One spelling per path: `/V1/units`, `//v1/mcp` or
 * `/v1/mcp/` would otherwise reach a route that `Security`'s path rules (no-store, the MCP
 * exemptions) did not recognise. No Effect request logger: it logs full URLs, invite codes
 * included; `Security` logs `http.request` instead.
 */
export const SERVE = { disableLogger: true, routerConfig: FindMyWay.strictConfig } as const;

export const layer = (options: Security.Options, panel?: PanelAssets.Options) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }),
    EventsStream.layer,
    ConsoleStream.layer,
    ForwardStream.layer,
    panel === undefined ? Layer.empty : PanelAssets.layer(panel),
    Security.layer(options),
    BodyLimits.layer,
  ).pipe(
    Layer.provide([
      HealthHandlers.layer,
      AuthHandlers.layer({ secureCookies: Security.secureCookies(options) }),
      AccessHandlers.layer,
      CatalogHandlers.layer,
      StorageHandlers.layer,
      RuntimeHandlers.layer,
      OperationsHandlers.layer,
      HistoryHandlers.layer,
      AlertsHandlers.layer,
      ConsoleHandlers.layer,
      GatewayHandlers.layer,
      FilesHandlers.layer,
      ModsHandlers.layer,
      BackupsHandlers.layer,
      BuildsHandlers.layer,
      SystemHandlers.layer,
    ]),
    Layer.provide([
      OperationQueries.layer,
      HistoryQueries.layer,
      AlertQueries.layer,
      TokenExpiry.layer,
      RunHistory.layer,
      UnitExec.layer,
      ConsoleSends.layer,
      BudgetUsage.layer,
    ]),
    Layer.provide([Authentication.layer, Undeclared.layer]),
    Layer.provide(HttpApiMiddleware.layerProblemDetails({ includeDetails: true })),
  );
