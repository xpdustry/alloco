import * as Schema from "effect/Schema";

import * as Access from "../Access.ts";
import * as Catalog from "../Catalog.ts";
import { EngineOffline } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import {
  OrgParams,
  ProjectParams,
  UnitParams,
  accepted,
  del,
  get,
  idList,
  patch,
} from "./Endpoints.ts";

export const listOrganisations = get("listOrganisations", "/orgs", {
  success: Access.OrganisationList,
});

export const getFleet = get("getFleet", "/orgs/:orgId/fleet", {
  params: OrgParams,
  success: Catalog.Fleet,
});

export const getFleets = get("getFleets", "/fleets", {
  query: { orgIds: idList(Ids.OrgId) },
  success: Catalog.FleetList,
});

export const listProjects = get("listProjects", "/orgs/:orgId/projects", {
  params: OrgParams,
  success: Catalog.ProjectList,
});

export const listUnits = get("listUnits", "/projects/:projectId/units", {
  params: ProjectParams,
  success: Catalog.UnitList,
});

export const getUnit = get("getUnit", "/units/:unitId", {
  params: UnitParams,
  success: Catalog.UnitSnapshot,
});

export const updateUnit = patch("updateUnit", "/units/:unitId", {
  params: UnitParams,
  payload: Catalog.UnitUpdate,
  success: Catalog.UnitChange,
  error: EngineOffline,
});

export const deleteUnit = del("deleteUnit", "/units/:unitId", {
  params: UnitParams,
  success: accepted,
  error: EngineOffline,
});

export const listRecipes = get("listRecipes", "/recipes", {
  query: {
    organisationId: Schema.optional(Ids.OrgId).annotate({
      description: "Filter to recipes allowed by this organisation.",
    }),
  },
  success: Catalog.RecipeList,
});
