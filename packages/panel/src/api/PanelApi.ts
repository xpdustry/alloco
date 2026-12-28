import { Authentication, SharedEndpoints, Undeclared } from "@alloco/contract";
import { HttpApi, HttpApiGroup, HttpApiMiddleware } from "effect/http-api";

const CatalogGroup = HttpApiGroup.make("catalog")
  .add(
    SharedEndpoints.getFleet,
    SharedEndpoints.listProjects,
    SharedEndpoints.listUnits,
    SharedEndpoints.getUnit,
    SharedEndpoints.listRecipes,
  )
  .middleware(Authentication);

export class PanelApi extends HttpApi.make("alloco")
  .add(CatalogGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}
