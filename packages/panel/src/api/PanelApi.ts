import { Authentication, SharedEndpoints } from "@alloco/contract";
import { HttpApi, HttpApiGroup } from "effect/http-api";

import { panelApi } from "./apiBundle.ts";

const CatalogGroup = HttpApiGroup.make("catalog")
  .add(
    SharedEndpoints.getFleet,
    SharedEndpoints.getFleets,
    SharedEndpoints.listProjects,
    SharedEndpoints.listUnits,
    SharedEndpoints.getUnit,
    SharedEndpoints.listRecipes,
  )
  .middleware(Authentication);

export class PanelApi extends panelApi(HttpApi.make("alloco").add(CatalogGroup)) {}
