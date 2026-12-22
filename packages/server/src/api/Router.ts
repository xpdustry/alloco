import { Api } from "@alloco/contract";
import { FindMyWay } from "effect/http";
import { HttpApiBuilder, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";

import * as ConsoleSends from "#lifecycle/ConsoleSends.ts";
import * as RunHistory from "#lifecycle/RunHistory.ts";
import * as UnitExec from "#lifecycle/UnitExec.ts";
import * as AlertQueries from "#ops/AlertQueries.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as HistoryQueries from "#ops/HistoryQueries.ts";
import * as OperationQueries from "#ops/OperationQueries.ts";
import * as TokenExpiry from "#ops/TokenExpiry.ts";

import * as Access from "./Access.ts";
import * as Alerts from "./Alerts.ts";
import * as Auth from "./Auth.ts";
import * as Authentication from "./Authentication.ts";
import * as Backups from "./Backups.ts";
import * as BodyLimits from "./BodyLimits.ts";
import * as Builds from "./Builds.ts";
import * as Catalog from "./Catalog.ts";
import * as Console from "./Console.ts";
import * as ConsoleStream from "./ConsoleStream.ts";
import * as EventsStream from "./EventsStream.ts";
import * as Files from "./Files.ts";
import * as ForwardStream from "./ForwardStream.ts";
import * as Gateway from "./Gateway.ts";
import * as Health from "./Health.ts";
import * as History from "./History.ts";
import * as Operations from "./Operations.ts";
import * as PanelAssets from "./PanelAssets.ts";
import * as Runtime from "./Runtime.ts";
import * as Security from "./Security.ts";
import * as Storage from "./Storage.ts";
import * as System from "./System.ts";
import * as Undeclared from "./Undeclared.ts";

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
      Health.layer,
      Auth.layer({ secureCookies: Security.secureCookies(options) }),
      Access.layer,
      Catalog.layer,
      Storage.layer,
      Runtime.layer,
      Operations.layer,
      History.layer,
      Alerts.layer,
      Console.layer,
      Gateway.layer,
      Files.layer,
      Backups.layer,
      Builds.layer,
      System.layer,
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
