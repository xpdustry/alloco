/** Endpoint group for projects, units, ports, variables, recipes, and Node Health. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Catalog from "../Catalog.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import {
  Approved,
  EngineRefusals,
  OrgParams,
  ProjectParams,
  Query,
  Refusals,
  UnitParams,
  accepted,
  changed,
  created,
  removed,
} from "./Endpoints.ts";

const Variables = Schema.Array(Catalog.Variable);
const RecipeParams = { recipeId: Ids.RecipeId };
const KeyParams = { key: Catalog.VariableKey };

export class CatalogGroup extends HttpApiGroup.make("catalog")
  .add(
    HttpApiEndpoint.get("listProjects", "/orgs/:orgId/projects", {
      params: OrgParams,
      success: Catalog.ProjectList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createProject", "/orgs/:orgId/projects", {
      params: OrgParams,
      headers: Approved,
      payload: Catalog.ProjectCreate,
      success: created(Catalog.Project),
      error: Refusals,
    }),
    HttpApiEndpoint.get("getProject", "/projects/:projectId", {
      params: ProjectParams,
      success: Catalog.ProjectSnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateProject", "/projects/:projectId", {
      params: ProjectParams,
      headers: Approved,
      payload: Catalog.ProjectUpdate,
      success: changed(Catalog.Project),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteProject", "/projects/:projectId", {
      params: ProjectParams,
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listUnits", "/projects/:projectId/units", {
      params: ProjectParams,
      success: Catalog.UnitList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createUnit", "/projects/:projectId/units", {
      params: ProjectParams,
      headers: Approved,
      payload: Catalog.UnitCreate,
      success: created(Catalog.UnitChange),
      error: EngineRefusals,
    }),
    HttpApiEndpoint.get("getUnit", "/units/:unitId", {
      params: UnitParams,
      success: Catalog.UnitSnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateUnit", "/units/:unitId", {
      params: UnitParams,
      headers: Approved,
      payload: Catalog.UnitUpdate,
      success: changed(Catalog.UnitChange),
      error: EngineRefusals,
    }),
    // Stops and removes the container, unit record, and managed files. Retains volumes except
    // those created during an incomplete initial setup.
    HttpApiEndpoint.delete("deleteUnit", "/units/:unitId", {
      params: UnitParams,
      headers: Approved,
      success: accepted,
      error: EngineRefusals,
    }),
    HttpApiEndpoint.get("listPorts", "/units/:unitId/ports", {
      params: UnitParams,
      success: Catalog.PortList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("addPort", "/units/:unitId/ports", {
      params: UnitParams,
      headers: Approved,
      payload: Catalog.PortCreate,
      success: created(Catalog.UnitPort),
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updatePort", "/units/:unitId/ports/:portId", {
      params: { ...UnitParams, portId: Ids.PortId },
      headers: Approved,
      payload: Catalog.PortUpdate,
      success: changed(Catalog.UnitPort),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("removePort", "/units/:unitId/ports/:portId", {
      params: { ...UnitParams, portId: Ids.PortId },
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listProjectVariables", "/projects/:projectId/variables", {
      params: ProjectParams,
      success: Catalog.VariableList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("editProjectVariables", "/projects/:projectId/variables", {
      params: ProjectParams,
      headers: Approved,
      payload: Catalog.VariableEdits,
      success: changed(Variables),
      error: Refusals,
    }),
    // Explicit secret reveal recorded in History; list endpoints never return secret values.
    HttpApiEndpoint.post("revealProjectSecret", "/projects/:projectId/variables/:key/reveal", {
      params: { ...ProjectParams, ...KeyParams },
      success: Catalog.RevealedSecret,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listUnitVariables", "/units/:unitId/variables", {
      params: UnitParams,
      success: Catalog.VariableList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("editUnitVariables", "/units/:unitId/variables", {
      params: UnitParams,
      headers: Approved,
      payload: Catalog.VariableEdits,
      success: changed(Variables),
      error: Refusals,
    }),
    HttpApiEndpoint.post("revealUnitSecret", "/units/:unitId/variables/:key/reveal", {
      params: { ...UnitParams, ...KeyParams },
      success: Catalog.RevealedSecret,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listRecipes", "/recipes", {
      query: {
        organisationId: Schema.optional(Ids.OrgId).annotate({
          description: "Only the recipes this organisation's new servers may run.",
        }),
      },
      success: Catalog.RecipeList,
      error: Refusals,
    }),
    HttpApiEndpoint.post("createRecipe", "/recipes", {
      headers: Approved,
      payload: Catalog.RecipeCreate,
      success: created(Catalog.Recipe),
      error: Refusals,
    }),
    HttpApiEndpoint.get("getRecipe", "/recipes/:recipeId", {
      params: RecipeParams,
      success: Catalog.RecipeSnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.get("listRecipeRevisions", "/recipes/:recipeId/revisions", {
      params: RecipeParams,
      query: {
        before: Schema.optional(Ids.RecipeRevisionId),
        limit: Schema.optional(Query.pageLimit),
      },
      success: Catalog.RecipeRevisionList,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getRecipeRevision", "/recipes/:recipeId/revisions/:revisionId", {
      params: { ...RecipeParams, revisionId: Ids.RecipeRevisionId },
      success: Catalog.RecipeRevisionSnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.patch("updateRecipe", "/recipes/:recipeId", {
      params: RecipeParams,
      headers: Approved,
      payload: Catalog.RecipeUpdate,
      success: changed(Catalog.Recipe),
      error: Refusals,
    }),
    HttpApiEndpoint.delete("deleteRecipe", "/recipes/:recipeId", {
      params: RecipeParams,
      headers: Approved,
      success: removed,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getNode", "/node", {
      success: Catalog.NodeIdentitySnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getNodeHealth", "/node/health", {
      headers: Approved,
      success: changed(Catalog.NodeHealthSnapshot),
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
