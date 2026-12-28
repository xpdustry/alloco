import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Catalog from "../Catalog.ts";
import * as Ids from "../Ids.ts";
import * as Resources from "../Resources.ts";
import { Authentication } from "./Authentication.ts";
import {
  EngineRefusals,
  OrgParams,
  ProjectParams,
  Query,
  SharedRefusals,
  UnitParams,
  created,
  removed,
} from "./Endpoints.ts";
import * as Shared from "./SharedEndpoints.ts";

const Variables = Schema.Array(Catalog.Variable);
const RecipeParams = { recipeId: Ids.RecipeId };
const KeyParams = { key: Catalog.VariableKey };

export class CatalogGroup extends HttpApiGroup.make("catalog")
  .add(
    Shared.getFleet,
    Shared.listProjects,
    HttpApiEndpoint.post("createProject", "/orgs/:orgId/projects", {
      params: OrgParams,
      payload: Catalog.ProjectCreate,
      success: created(Catalog.Project),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getProject", "/projects/:projectId", {
      params: ProjectParams,
      success: Catalog.ProjectSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateProject", "/projects/:projectId", {
      params: ProjectParams,
      payload: Catalog.ProjectUpdate,
      success: Catalog.Project,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteProject", "/projects/:projectId", {
      params: ProjectParams,
      success: removed,
      error: SharedRefusals,
    }),
    Shared.listUnits,
    HttpApiEndpoint.post("createUnit", "/projects/:projectId/units", {
      params: ProjectParams,
      payload: Catalog.UnitCreate,
      success: created(Catalog.UnitChange),
      error: EngineRefusals,
    }),
    Shared.getUnit,
    Shared.updateUnit,
    Shared.deleteUnit,
    HttpApiEndpoint.get("draftUnitRecipe", "/units/:unitId/recipe-draft", {
      params: UnitParams,
      success: Catalog.RecipeDraft,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listPorts", "/units/:unitId/ports", {
      params: UnitParams,
      success: Catalog.PortList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("addPort", "/units/:unitId/ports", {
      params: UnitParams,
      payload: Catalog.PortCreate,
      success: created(Catalog.UnitPort),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updatePort", "/units/:unitId/ports/:portId", {
      params: { ...UnitParams, portId: Ids.PortId },
      payload: Catalog.PortUpdate,
      success: Catalog.UnitPort,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("removePort", "/units/:unitId/ports/:portId", {
      params: { ...UnitParams, portId: Ids.PortId },
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listProjectVariables", "/projects/:projectId/variables", {
      params: ProjectParams,
      success: Catalog.VariableList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("editProjectVariables", "/projects/:projectId/variables", {
      params: ProjectParams,
      payload: Catalog.VariableEdits,
      success: Variables,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("revealProjectSecret", "/projects/:projectId/variables/:key/reveal", {
      params: { ...ProjectParams, ...KeyParams },
      success: Catalog.RevealedSecret,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listUnitVariables", "/units/:unitId/variables", {
      params: UnitParams,
      success: Catalog.VariableList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("editUnitVariables", "/units/:unitId/variables", {
      params: UnitParams,
      payload: Catalog.VariableEdits,
      success: Variables,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("revealUnitSecret", "/units/:unitId/variables/:key/reveal", {
      params: { ...UnitParams, ...KeyParams },
      success: Catalog.RevealedSecret,
      error: SharedRefusals,
    }),
    Shared.listRecipes,
    HttpApiEndpoint.post("createRecipe", "/recipes", {
      payload: Catalog.RecipeCreate,
      success: created(Catalog.Recipe),
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("checkRecipe", "/recipe-checks", {
      payload: Catalog.RecipeCheck,
      success: Catalog.RecipeChecked,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getRecipe", "/recipes/:recipeId", {
      params: RecipeParams,
      success: Catalog.RecipeSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("listRecipeRevisions", "/recipes/:recipeId/revisions", {
      params: RecipeParams,
      query: {
        before: Schema.optional(Ids.RecipeRevisionId),
        limit: Schema.optional(Query.pageLimit),
      },
      success: Catalog.RecipeRevisionList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getRecipeRevision", "/recipes/:recipeId/revisions/:revisionId", {
      params: { ...RecipeParams, revisionId: Ids.RecipeRevisionId },
      success: Catalog.RecipeRevisionSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.patch("updateRecipe", "/recipes/:recipeId", {
      params: RecipeParams,
      payload: Catalog.RecipeUpdate,
      success: Catalog.Recipe,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.delete("deleteRecipe", "/recipes/:recipeId", {
      params: RecipeParams,
      success: removed,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("resolveLink", "/links/:kind/:code", {
      params: { kind: Resources.LinkKind, code: Resources.LinkCode },
      success: Resources.LinkTarget,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getResourceParent", "/resources/:resourceId/parent", {
      params: { resourceId: Resources.ChildId },
      success: Resources.ResourceParent,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getNode", "/node", {
      success: Catalog.NodeIdentitySnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("getNodeHealth", "/node/health", {
      success: Catalog.NodeHealthSnapshot,
      error: SharedRefusals,
    }),
  )
  .middleware(Authentication) {}
