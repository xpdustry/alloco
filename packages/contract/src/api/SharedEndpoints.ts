import { HttpApiEndpoint } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Access from "../Access.ts";
import * as Catalog from "../Catalog.ts";
import * as Ids from "../Ids.ts";
import {
  accepted,
  EngineRefusals,
  OrgParams,
  ProjectParams,
  SharedRefusals,
  UnitParams,
} from "./Endpoints.ts";

export const listOrganisations = HttpApiEndpoint.get("listOrganisations", "/orgs", {
  success: Access.OrganisationList,
  error: SharedRefusals,
});

export const getFleet = HttpApiEndpoint.get("getFleet", "/orgs/:orgId/fleet", {
  params: OrgParams,
  success: Catalog.Fleet,
  error: SharedRefusals,
});

export const listProjects = HttpApiEndpoint.get("listProjects", "/orgs/:orgId/projects", {
  params: OrgParams,
  success: Catalog.ProjectList,
  error: SharedRefusals,
});

export const listUnits = HttpApiEndpoint.get("listUnits", "/projects/:projectId/units", {
  params: ProjectParams,
  success: Catalog.UnitList,
  error: SharedRefusals,
});

export const getUnit = HttpApiEndpoint.get("getUnit", "/units/:unitId", {
  params: UnitParams,
  success: Catalog.UnitSnapshot,
  error: SharedRefusals,
});

export const updateUnit = HttpApiEndpoint.patch("updateUnit", "/units/:unitId", {
  params: UnitParams,
  payload: Catalog.UnitUpdate,
  success: Catalog.UnitChange,
  error: EngineRefusals,
});

export const deleteUnit = HttpApiEndpoint.delete("deleteUnit", "/units/:unitId", {
  params: UnitParams,
  success: accepted,
  error: EngineRefusals,
});

export const listRecipes = HttpApiEndpoint.get("listRecipes", "/recipes", {
  query: {
    organisationId: Schema.optional(Ids.OrgId).annotate({
      description: "Filter to recipes allowed by this organisation's recipe policy.",
    }),
  },
  success: Catalog.RecipeList,
  error: SharedRefusals,
});
