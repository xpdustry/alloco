import { HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Catalog from "../Catalog.ts";
import { EngineOffline } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import * as Resources from "../Resources.ts";
import { Authentication } from "./Authentication.ts";
import {
  OrgParams,
  ProjectParams,
  UnitParams,
  Query,
  created,
  removed,
  del,
  get,
  idList,
  patch,
  post,
} from "./Endpoints.ts";
import * as Shared from "./SharedEndpoints.ts";

const Variables = Schema.Array(Catalog.Variable);
const RecipeParams = { recipeId: Ids.RecipeId };
const KeyParams = { key: Catalog.VariableKey };

export class CatalogGroup extends HttpApiGroup.make("catalog")
  .add(
    Shared.getFleet,
    Shared.getFleets,
    Shared.listProjects,
    post("createProject", "/orgs/:orgId/projects", {
      params: OrgParams,
      payload: Catalog.ProjectCreate,
      success: created(Catalog.Project),
    }),
    get("getProject", "/projects/:projectId", {
      params: ProjectParams,
      success: Catalog.ProjectSnapshot,
    }),
    patch("updateProject", "/projects/:projectId", {
      params: ProjectParams,
      payload: Catalog.ProjectUpdate,
      success: Catalog.Project,
    }),
    del("deleteProject", "/projects/:projectId", { params: ProjectParams, success: removed }),
    Shared.listUnits,
    post("createUnit", "/projects/:projectId/units", {
      params: ProjectParams,
      payload: Catalog.UnitCreate,
      success: created(Catalog.UnitChange),
      error: EngineOffline,
    }),
    Shared.getUnit,
    Shared.updateUnit,
    Shared.deleteUnit,
    get("draftUnitRecipe", "/units/:unitId/recipe-draft", {
      params: UnitParams,
      success: Catalog.RecipeDraft,
    }),
    get("listPorts", "/units/:unitId/ports", { params: UnitParams, success: Catalog.PortList }),
    get("listProjectPorts", "/projects/:projectId/ports", {
      params: ProjectParams,
      success: Catalog.PortList,
    }),
    get("getPorts", "/ports", {
      query: { projectIds: idList(Ids.ProjectId) },
      success: Catalog.ProjectPortList,
    }),
    post("addPort", "/units/:unitId/ports", {
      params: UnitParams,
      payload: Catalog.PortCreate,
      success: created(Catalog.UnitPort),
    }),
    patch("updatePort", "/units/:unitId/ports/:portId", {
      params: { ...UnitParams, portId: Ids.PortId },
      payload: Catalog.PortUpdate,
      success: Catalog.UnitPort,
    }),
    del("removePort", "/units/:unitId/ports/:portId", {
      params: { ...UnitParams, portId: Ids.PortId },
      success: removed,
    }),
    get("listProjectVariables", "/projects/:projectId/variables", {
      params: ProjectParams,
      success: Catalog.VariableList,
    }),
    post("editProjectVariables", "/projects/:projectId/variables", {
      params: ProjectParams,
      payload: Catalog.VariableEdits,
      success: Variables,
    }),
    post("revealProjectSecret", "/projects/:projectId/variables/:key/reveal", {
      params: { ...ProjectParams, ...KeyParams },
      success: Catalog.RevealedSecret,
    }),
    get("listUnitVariables", "/units/:unitId/variables", {
      params: UnitParams,
      success: Catalog.VariableList,
    }),
    post("editUnitVariables", "/units/:unitId/variables", {
      params: UnitParams,
      payload: Catalog.VariableEdits,
      success: Variables,
    }),
    post("revealUnitSecret", "/units/:unitId/variables/:key/reveal", {
      params: { ...UnitParams, ...KeyParams },
      success: Catalog.RevealedSecret,
    }),
    Shared.listRecipes,
    post("createRecipe", "/recipes", {
      payload: Catalog.RecipeCreate,
      success: created(Catalog.Recipe),
    }),
    post("checkRecipe", "/recipe-checks", {
      payload: Catalog.RecipeCheck,
      success: Catalog.RecipeChecked,
    }),
    get("getRecipe", "/recipes/:recipeId", {
      params: RecipeParams,
      success: Catalog.RecipeSnapshot,
    }),
    get("listRecipeRevisions", "/recipes/:recipeId/revisions", {
      params: RecipeParams,
      query: {
        before: Schema.optional(Ids.RecipeRevisionId),
        limit: Schema.optional(Query.pageLimit),
      },
      success: Catalog.RecipeRevisionList,
    }),
    get("getRecipeRevision", "/recipes/:recipeId/revisions/:revisionId", {
      params: { ...RecipeParams, revisionId: Ids.RecipeRevisionId },
      success: Catalog.RecipeRevisionSnapshot,
    }),
    patch("updateRecipe", "/recipes/:recipeId", {
      params: RecipeParams,
      payload: Catalog.RecipeUpdate,
      success: Catalog.Recipe,
    }),
    del("deleteRecipe", "/recipes/:recipeId", { params: RecipeParams, success: removed }),
    get("resolveLink", "/links/:kind/:code", {
      params: { kind: Resources.LinkKind, code: Resources.LinkCode },
      success: Resources.LinkTarget,
    }),
    get("getResourceParent", "/resources/:resourceId/parent", {
      params: { resourceId: Resources.ChildId },
      success: Resources.ResourceParent,
    }),
    get("getNode", "/node", { success: Catalog.NodeIdentitySnapshot }),
    get("getNodeHealth", "/node/health", { success: Catalog.NodeHealthSnapshot }),
  )
  .middleware(Authentication) {}
