import { Api, Catalog, type Ids } from "@alloco/contract";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Projects } from "#catalog/Projects.ts";
import { parentOf, resolveLink } from "#catalog/ResourceLinks.ts";
import { Units } from "#catalog/Units.ts";
import { type Owner, type StoredEdit, Variables } from "#catalog/Variables.ts";
import { NodeIdentity } from "#domains/NodeIdentity.ts";
import { madeUpSecret } from "#recipes/format/Generated.ts";
import * as RecipeDrafts from "#recipes/RecipeDrafts.ts";
import { checked, Recipes } from "#recipes/Recipes.ts";
import * as NodeHealth from "#system/NodeHealth.ts";
import { SelfUpdate } from "#system/SelfUpdate.ts";
import { UnitChanges } from "#units/UnitChanges.ts";
import * as Readiness from "#units/UnitReadinessTracker.ts";
import { checkProjectEdits, checkRecipeEdits, generatedLength } from "#units/UnitSpecs.ts";

import {
  accepted,
  as,
  by,
  DEFAULT_PAGE_LIMIT,
  engineGate,
  flat,
  valueOf,
} from "./HandlerContext.ts";

const projectOwner = (id: Ids.ProjectId): Owner => ({ kind: "project", id });
const unitOwner = (id: Ids.UnitId): Owner => ({ kind: "unit", id });

export const layer = HttpApiBuilder.group(
  Api,
  "catalog",
  Effect.fn("Catalog.handlers")(function* (handlers) {
    const projects = yield* Projects;
    const units = yield* Units;
    const recipes = yield* Recipes;
    const variables = yield* Variables;
    const node = yield* NodeIdentity;
    const updates = yield* SelfUpdate;
    const authorizer = yield* Authorizer;
    const changes = yield* UnitChanges;
    const engine = yield* engineGate;

    /** Checks run on every read: what an operator changed shows at once, not at the next probe. */
    const readiness = yield* Spans.services<Effect.Services<typeof Readiness.check>>();
    const live = Clock.currentTimeMillis.pipe(
      Effect.flatMap(Readiness.healthChecks),
      Effect.provideContext(readiness),
    );
    const liveIds = new Set(["readiness"]);

    const madeUp = Effect.fnUntraced(function* (
      who: Principal,
      owner: Owner,
      edit: Catalog.VariableEdit,
    ) {
      if (edit.op !== "generate") return edit;
      const asked =
        edit.length ??
        (owner.kind === "unit"
          ? yield* valueOf(authorizer.read(who, () => generatedLength(owner.id, edit.key)))
          : undefined);
      const made: StoredEdit = {
        op: "set",
        key: edit.key,
        kind: "secret",
        value: madeUpSecret(asked ?? Catalog.GENERATED_LENGTH_DEFAULT),
        revision: edit.revision,
      };
      return made;
    });
    const editVariables = Effect.fnUntraced(function* (
      who: Principal,
      owner: Owner,
      edits: ReadonlyArray<Catalog.VariableEdit>,
    ) {
      const stored = yield* Effect.forEach(edits, (edit) => madeUp(who, owner, edit), {
        concurrency: 1,
      });
      return yield* variables.edit<StoredEdit>(who, owner, stored, (target, sent) =>
        target.kind === "unit"
          ? checkRecipeEdits(target.id, sent)
          : checkProjectEdits(target.id, sent),
      );
    });

    return handlers.handleAll({
      getFleet: by((who, { params }) => flat(projects.fleet(who, params.orgId))),
      getFleets: by((who, { query }) => projects.fleets(who, query.orgIds).pipe(as("fleets"))),
      listProjects: by((who, { params }) => projects.list(who, params.orgId).pipe(as("projects"))),
      createProject: by((who, { params, payload }) => projects.create(who, params.orgId, payload)),
      getProject: by((who, { params }) => projects.get(who, params.projectId).pipe(as("project"))),
      updateProject: by((who, { params, payload }) =>
        projects.update(who, params.projectId, payload),
      ),
      deleteProject: by((who, { params }) => projects.delete(who, params.projectId)),
      listUnits: by((who, { params }) => units.list(who, params.projectId).pipe(as("units"))),
      createUnit: by((who, { params: { projectId: project }, payload }) => {
        const create = { action: "unit.create", targets: { project } } as const;
        return Effect.andThen(
          authorizer.admits(who, [create]),
          changes.create(who, project, payload, (checks) =>
            engine.admits(who, [create, ...checks]),
          ),
        );
      }),
      getUnit: by((who, { params }) => units.get(who, params.unitId).pipe(as("unit"))),
      updateUnit: by((who, { params: { unitId: unit }, payload }) => {
        const update = { action: "unit.update", targets: { unit } } as const;
        return Effect.andThen(
          authorizer.admits(who, [update]),
          changes.update(who, unit, payload, (checks) => engine.admits(who, [update, ...checks])),
        );
      }),
      deleteUnit: by((who, { params: { unitId: unit } }) =>
        Effect.andThen(
          engine.admits(who, [{ action: "unit.delete", targets: { unit } }]),
          accepted(changes.remove(who, unit)),
        ),
      ),
      draftUnitRecipe: by((who, { params }) =>
        valueOf(authorizer.read(who, (viewer) => RecipeDrafts.draftOf(viewer, params.unitId))),
      ),
      listPorts: by((who, { params }) => units.ports(who, params.unitId).pipe(as("ports"))),
      listProjectPorts: by((who, { params }) =>
        units.projectPorts(who, params.projectId).pipe(as("ports")),
      ),
      getPorts: by((who, { query }) => units.portsOf(who, query.projectIds).pipe(as("projects"))),
      addPort: by((who, { params, payload }) => units.addPort(who, params.unitId, payload)),
      updatePort: by((who, { params, payload }) =>
        units.updatePort(who, params.unitId, params.portId, payload),
      ),
      removePort: by((who, { params }) => units.removePort(who, params.unitId, params.portId)),
      listProjectVariables: by((who, { params }) =>
        variables.list(who, projectOwner(params.projectId)).pipe(as("variables")),
      ),
      editProjectVariables: by((who, { params, payload }) =>
        editVariables(who, projectOwner(params.projectId), payload.edits),
      ),
      revealProjectSecret: by((who, { params }) =>
        variables.reveal(who, projectOwner(params.projectId), params.key),
      ),
      listUnitVariables: by((who, { params }) => flat(variables.listUnit(who, params.unitId))),
      editUnitVariables: by((who, { params, payload }) =>
        editVariables(who, unitOwner(params.unitId), payload.edits),
      ),
      revealUnitSecret: by((who, { params }) =>
        variables.reveal(who, unitOwner(params.unitId), params.key),
      ),
      listRecipes: by((who, { query }) =>
        recipes.list(who, query.organisationId).pipe(as("recipes")),
      ),
      createRecipe: by((who, { payload }) => recipes.create(who, payload)),
      // Only those who may save a recipe check one: nobody else can use the answer.
      checkRecipe: by((who, { payload }) =>
        valueOf(authorizer.read(who, (viewer) => viewer.require("recipe.write", {}))).pipe(
          Effect.map(() => checked(payload.yaml)),
        ),
      ),
      getRecipe: by((who, { params }) => recipes.get(who, params.recipeId).pipe(as("recipe"))),
      listRecipeRevisions: by((who, { params, query: { limit = DEFAULT_PAGE_LIMIT, before } }) =>
        flat(recipes.revisions(who, params.recipeId, { before, limit })),
      ),
      getRecipeRevision: by((who, { params }) =>
        recipes.revision(who, params.recipeId, params.revisionId).pipe(as("revision")),
      ),
      updateRecipe: by((who, { params, payload }) => recipes.update(who, params.recipeId, payload)),
      deleteRecipe: by((who, { params }) => recipes.delete(who, params.recipeId)),
      resolveLink: by((who, { params }) =>
        valueOf(authorizer.read(who, (viewer) => resolveLink(viewer, params.kind, params.code))),
      ),
      getResourceParent: by((who, { params }) =>
        valueOf(authorizer.read(who, (viewer) => parentOf(viewer, params.resourceId))),
      ),
      getNode: by((who) => node.read(who, updates.availableVersion).pipe(as("node"))),
      getNodeHealth: by((who) =>
        Effect.zipWith(NodeHealth.read(who), live, ({ cursor, value }, fresh) => {
          const checks = [...fresh, ...value.checks.filter((check) => !liveIds.has(check.id))];
          return { cursor, report: { checks: checks.map(NodeHealth.printable) } };
        }),
      ),
    });
  }),
);
