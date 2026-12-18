import { Api, type Backups, type Catalog, Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { resolveLink } from "#catalog/Links.ts";
import { NodeHealth } from "#catalog/NodeHealth.ts";
import { NodeIdentity } from "#catalog/NodeIdentity.ts";
import { parentOf } from "#catalog/Parents.ts";
import { Projects } from "#catalog/Projects.ts";
import { checked, Recipes } from "#catalog/Recipes.ts";
import { Units } from "#catalog/Units.ts";
import { type Owner, Variables } from "#catalog/Variables.ts";
import { CaddySync } from "#gateway/CaddySync.ts";
import { gatewayOverlay } from "#lifecycle/NodeProbe.ts";
import * as Readiness from "#lifecycle/Readiness.ts";
import * as RecipeDrafts from "#lifecycle/RecipeDrafts.ts";
import { UnitChanges } from "#lifecycle/UnitChanges.ts";
import { checkProjectEdits, checkRecipeEdits } from "#lifecycle/UnitSpecs.ts";
import * as Spans from "#observability/Spans.ts";

import { asCaller, call, snapshot } from "./Callers.ts";
import * as EngineGate from "./EngineGate.ts";
import { referenced } from "./Named.ts";
import { DEFAULT_PAGE_LIMIT } from "./Operations.ts";
import { concealed, problems, problemsOnEngine } from "./ProblemMap.ts";

const projectOwner = (id: Ids.ProjectId): Owner => ({ kind: "project", id });
const unitOwner = (id: Ids.UnitId): Owner => ({ kind: "unit", id });
const accepted = (operationId: Ids.OperationId): Backups.OperationAccepted => ({ operationId });

export const layer = HttpApiBuilder.group(
  Api,
  "catalog",
  Effect.fn("Catalog.handlers")(function* (handlers) {
    const projects = yield* Projects;
    const units = yield* Units;
    const recipes = yield* Recipes;
    const variables = yield* Variables;
    const health = yield* NodeHealth;
    const readiness = yield* Spans.services<Effect.Services<typeof Readiness.check>>();
    const caddySync = yield* CaddySync;
    /** Checks evaluated on every read: what an operator changed shows at once, not at the next probe. */
    const live = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const findings = yield* Readiness.healthChecks(now);
      const { overlay } = yield* caddySync.status;
      return [...findings, { ...gatewayOverlay(overlay), ranAt: DateTime.makeUnsafe(now) }];
    }).pipe(Effect.provideContext(readiness));
    const liveIds = new Set(["readiness", "gateway-overlay"]);
    const node = yield* NodeIdentity;
    const authorizer = yield* Authorizer;
    const changes = yield* UnitChanges;
    const engine = yield* EngineGate.make;

    const editVariables = (owner: Owner, edits: ReadonlyArray<Catalog.VariableEdit>) =>
      call(variables.edit<Catalog.VariableEdit>, owner, edits, (target, sent) =>
        target.kind === "unit"
          ? checkRecipeEdits(target.id, sent)
          : checkProjectEdits(target.id, sent),
      );
    const revealSecret = (owner: Owner, key: string) => call(variables.reveal, owner, key);

    return handlers
      .handle("listProjects", ({ params }) => snapshot("projects", projects.list, params.orgId))
      .handle("createProject", ({ params, payload }) =>
        call(projects.create, params.orgId, payload),
      )
      .handle("getProject", ({ params }) => snapshot("project", projects.get, params.projectId))
      .handle("updateProject", ({ params, payload }) =>
        call(projects.update, params.projectId, payload),
      )
      .handle("deleteProject", ({ params }) => call(projects.delete, params.projectId))
      .handle("listUnits", ({ params }) => snapshot("units", units.list, params.projectId))
      .handle("createUnit", ({ params, payload }) =>
        asCaller((principal) => {
          const primary = {
            action: "unit.create",
            targets: { project: params.projectId },
          } as const;
          const named = referenced("catalog.createUnit", { body: payload });
          return Effect.andThen(
            problems(authorizer.admits(principal, [primary], named)),
            problemsOnEngine(
              changes.create(principal, params.projectId, payload, (checks) =>
                engine.required(principal, [primary, ...checks], named),
              ),
            ),
          ).pipe(concealed(params.projectId));
        }),
      )
      .handle("getUnit", ({ params }) => snapshot("unit", units.get, params.unitId))
      .handle("updateUnit", ({ params, payload }) =>
        asCaller((principal) => {
          const primary = { action: "unit.update", targets: { unit: params.unitId } } as const;
          const named = referenced("catalog.updateUnit", { body: payload });
          return Effect.andThen(
            problems(authorizer.admits(principal, [primary], named)),
            problemsOnEngine(
              changes.update(principal, params.unitId, payload, (checks) =>
                engine.required(principal, [primary, ...checks], named),
              ),
            ),
          ).pipe(concealed(params.unitId));
        }),
      )
      .handle("deleteUnit", ({ params }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              [{ action: "unit.delete", targets: { unit: params.unitId } }],
              Effect.map(changes.remove(principal, params.unitId), accepted),
            )
            .pipe(concealed(params.unitId)),
        ),
      )
      .handle("draftUnitRecipe", ({ params }) =>
        Effect.map(
          call((principal) =>
            authorizer.read(principal, (viewer) => RecipeDrafts.draftOf(viewer, params.unitId)),
          ),
          (seen) => seen.value,
        ),
      )
      .handle("listPorts", ({ params }) => snapshot("ports", units.ports, params.unitId))
      .handle("addPort", ({ params, payload }) => call(units.addPort, params.unitId, payload))
      .handle("updatePort", ({ params, payload }) =>
        call(units.updatePort, params.unitId, params.portId, payload),
      )
      .handle("removePort", ({ params }) => call(units.removePort, params.unitId, params.portId))
      .handle("listProjectVariables", ({ params }) =>
        snapshot("variables", variables.list, projectOwner(params.projectId)),
      )
      .handle("editProjectVariables", ({ params, payload }) =>
        editVariables(projectOwner(params.projectId), payload.edits),
      )
      .handle("revealProjectSecret", ({ params }) =>
        revealSecret(projectOwner(params.projectId), params.key),
      )
      .handle("listUnitVariables", ({ params }) =>
        Effect.map(call(variables.listUnit, params.unitId), ({ cursor, value }) => ({
          cursor,
          ...value,
        })),
      )
      .handle("editUnitVariables", ({ params, payload }) =>
        editVariables(unitOwner(params.unitId), payload.edits),
      )
      .handle("revealUnitSecret", ({ params }) =>
        revealSecret(unitOwner(params.unitId), params.key),
      )
      .handle("listRecipes", ({ query }) => snapshot("recipes", recipes.list, query.organisationId))
      .handle("createRecipe", ({ payload }) => call(recipes.create, payload))
      .handle("checkRecipe", ({ payload }) =>
        call((principal) =>
          authorizer.read(principal, (viewer) =>
            // Only those who may save a recipe check one: nobody else can use the answer.
            Effect.andThen(
              viewer.require("recipe.write", {}),
              Effect.sync(() => checked(payload.yaml)),
            ),
          ),
        ).pipe(Effect.map(({ value }) => value)),
      )
      .handle("getRecipe", ({ params }) => snapshot("recipe", recipes.get, params.recipeId))
      .handle("listRecipeRevisions", ({ params, query }) =>
        call(recipes.revisions, params.recipeId, {
          before: query.before,
          limit: query.limit ?? DEFAULT_PAGE_LIMIT,
        }).pipe(Effect.map(({ cursor, value }) => ({ cursor, ...value }))),
      )
      .handle("getRecipeRevision", ({ params }) =>
        snapshot("revision", recipes.revision, params.recipeId, params.revisionId),
      )
      .handle("updateRecipe", ({ params, payload }) =>
        call(recipes.update, params.recipeId, payload),
      )
      .handle("deleteRecipe", ({ params }) => call(recipes.delete, params.recipeId))
      .handle("resolveLink", ({ params }) =>
        call((principal) =>
          authorizer.read(principal, (viewer) => resolveLink(viewer, params.kind, params.code)),
        ).pipe(Effect.map(({ value }) => value)),
      )
      .handle("getResourceParent", ({ params }) =>
        call((principal) =>
          authorizer.read(principal, (viewer) => parentOf(viewer, params.resourceId)),
        ).pipe(Effect.map(({ value }) => value)),
      )
      .handle("getNode", () => snapshot("node", node.read))
      .handle("getNodeHealth", () =>
        call(health.read).pipe(
          Effect.zipWith(live, ({ cursor, value }, fresh) => ({
            cursor,
            report: {
              checks: [...fresh, ...value.checks.filter((check) => !liveIds.has(check.id))],
            },
          })),
        ),
      );
  }),
);
