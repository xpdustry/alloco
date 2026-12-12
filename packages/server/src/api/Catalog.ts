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
import { Recipes } from "#catalog/Recipes.ts";
import { Units } from "#catalog/Units.ts";
import { type Owner, Variables } from "#catalog/Variables.ts";
import { CaddySync } from "#gateway/CaddySync.ts";
import { gatewayOverlay } from "#lifecycle/NodeProbe.ts";
import * as Readiness from "#lifecycle/Readiness.ts";
import { UnitChanges } from "#lifecycle/UnitChanges.ts";
import { checkProjectEdits, checkRecipeEdits } from "#lifecycle/UnitSpecs.ts";

import { asCaller } from "./Callers.ts";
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
    const readiness = yield* Effect.context<Effect.Services<typeof Readiness.check>>();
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

    const listVariables = (owner: Owner) =>
      asCaller((principal) =>
        problems(variables.list(principal, owner)).pipe(
          Effect.map(({ cursor, value }) => ({ cursor, variables: value })),
        ),
      );
    const editVariables = (owner: Owner, edits: ReadonlyArray<Catalog.VariableEdit>) =>
      asCaller((principal) =>
        problems(
          variables.edit(principal, owner, edits, (target, sent) =>
            target.kind === "unit"
              ? checkRecipeEdits(target.id, sent)
              : checkProjectEdits(target.id, sent),
          ),
        ),
      );
    const revealSecret = (owner: Owner, key: string) =>
      asCaller((principal) => problems(variables.reveal(principal, owner, key)));

    return handlers
      .handle("listProjects", ({ params }) =>
        asCaller((principal) =>
          problems(projects.list(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, projects: value })),
          ),
        ),
      )
      .handle("createProject", ({ params, payload }) =>
        asCaller((principal) => problems(projects.create(principal, params.orgId, payload))),
      )
      .handle("getProject", ({ params }) =>
        asCaller((principal) =>
          problems(projects.get(principal, params.projectId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, project: value })),
          ),
        ),
      )
      .handle("updateProject", ({ params, payload }) =>
        asCaller((principal) => problems(projects.update(principal, params.projectId, payload))),
      )
      .handle("deleteProject", ({ params }) =>
        asCaller((principal) => problems(projects.delete(principal, params.projectId))),
      )
      .handle("listUnits", ({ params }) =>
        asCaller((principal) =>
          problems(units.list(principal, params.projectId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, units: value })),
          ),
        ),
      )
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
      .handle("getUnit", ({ params }) =>
        asCaller((principal) =>
          problems(units.get(principal, params.unitId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, unit: value })),
          ),
        ),
      )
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
      .handle("listPorts", ({ params }) =>
        asCaller((principal) =>
          problems(units.ports(principal, params.unitId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, ports: value })),
          ),
        ),
      )
      .handle("addPort", ({ params, payload }) =>
        asCaller((principal) => problems(units.addPort(principal, params.unitId, payload))),
      )
      .handle("updatePort", ({ params, payload }) =>
        asCaller((principal) =>
          problems(units.updatePort(principal, params.unitId, params.portId, payload)),
        ),
      )
      .handle("removePort", ({ params }) =>
        asCaller((principal) =>
          problems(units.removePort(principal, params.unitId, params.portId)),
        ),
      )
      .handle("listProjectVariables", ({ params }) => listVariables(projectOwner(params.projectId)))
      .handle("editProjectVariables", ({ params, payload }) =>
        editVariables(projectOwner(params.projectId), payload.edits),
      )
      .handle("revealProjectSecret", ({ params }) =>
        revealSecret(projectOwner(params.projectId), params.key),
      )
      .handle("listUnitVariables", ({ params }) => listVariables(unitOwner(params.unitId)))
      .handle("editUnitVariables", ({ params, payload }) =>
        editVariables(unitOwner(params.unitId), payload.edits),
      )
      .handle("revealUnitSecret", ({ params }) =>
        revealSecret(unitOwner(params.unitId), params.key),
      )
      .handle("listRecipes", ({ query }) =>
        asCaller((principal) =>
          problems(recipes.list(principal, query.organisationId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, recipes: value })),
          ),
        ),
      )
      .handle("createRecipe", ({ payload }) =>
        asCaller((principal) => problems(recipes.create(principal, payload))),
      )
      .handle("getRecipe", ({ params }) =>
        asCaller((principal) =>
          problems(recipes.get(principal, params.recipeId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, recipe: value })),
          ),
        ),
      )
      .handle("listRecipeRevisions", ({ params, query }) =>
        asCaller((principal) =>
          problems(
            recipes.revisions(principal, params.recipeId, {
              before: query.before,
              limit: query.limit ?? DEFAULT_PAGE_LIMIT,
            }),
          ).pipe(Effect.map(({ cursor, value }) => ({ cursor, ...value }))),
        ),
      )
      .handle("getRecipeRevision", ({ params }) =>
        asCaller((principal) =>
          problems(recipes.revision(principal, params.recipeId, params.revisionId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, revision: value })),
          ),
        ),
      )
      .handle("updateRecipe", ({ params, payload }) =>
        asCaller((principal) => problems(recipes.update(principal, params.recipeId, payload))),
      )
      .handle("deleteRecipe", ({ params }) =>
        asCaller((principal) => problems(recipes.delete(principal, params.recipeId))),
      )
      .handle("resolveLink", ({ params }) =>
        asCaller((principal) =>
          problems(
            authorizer.read(principal, (viewer) => resolveLink(viewer, params.kind, params.code)),
          ).pipe(Effect.map(({ value }) => value)),
        ),
      )
      .handle("getResourceParent", ({ params }) =>
        asCaller((principal) =>
          problems(
            authorizer.read(principal, (viewer) => parentOf(viewer, params.resourceId)),
          ).pipe(Effect.map(({ value }) => value)),
        ),
      )
      .handle("getNode", () =>
        asCaller((principal) =>
          problems(node.read(principal)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, node: value })),
          ),
        ),
      )
      .handle("getNodeHealth", () =>
        asCaller((principal) =>
          problems(
            health.read(principal).pipe(
              Effect.zipWith(live, ({ cursor, value }, fresh) => ({
                cursor,
                report: {
                  checks: [...fresh, ...value.checks.filter((check) => !liveIds.has(check.id))],
                },
              })),
            ),
          ),
        ),
      );
  }),
);
