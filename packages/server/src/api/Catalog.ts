import { Api, type Backups, type Catalog, Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Authorizer } from "#access/Authorizer.ts";
import { NodeHealth } from "#catalog/NodeHealth.ts";
import { NodeIdentity } from "#catalog/NodeIdentity.ts";
import { Projects } from "#catalog/Projects.ts";
import { Recipes } from "#catalog/Recipes.ts";
import { Units } from "#catalog/Units.ts";
import { type Owner, Variables } from "#catalog/Variables.ts";
import { CaddySync } from "#gateway/CaddySync.ts";
import { gatewayOverlay } from "#lifecycle/NodeProbe.ts";
import * as Readiness from "#lifecycle/Readiness.ts";
import { UnitChanges } from "#lifecycle/UnitChanges.ts";
import { checkProjectEdits, checkRecipeEdits } from "#lifecycle/UnitSpecs.ts";

import { asCaller, approved } from "./Callers.ts";
import * as EngineGate from "./EngineGate.ts";
import { referenced } from "./Named.ts";
import { DEFAULT_PAGE_LIMIT } from "./Operations.ts";
import { concealed, problems, settled, settledOnEngine } from "./ProblemMap.ts";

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
      const checks = yield* Readiness.check;
      const now = yield* Clock.currentTimeMillis;
      const { overlay } = yield* caddySync.status;
      return [
        Readiness.asHealthCheck(checks, now),
        { ...gatewayOverlay(overlay), ranAt: DateTime.makeUnsafe(now) },
      ];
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
    const editVariables = (
      owner: Owner,
      headers: Parameters<typeof approved>[0],
      edits: ReadonlyArray<Catalog.VariableEdit>,
    ) =>
      asCaller((principal) =>
        settled(
          variables.edit(principal, owner, edits, approved(headers), (target, sent) =>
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
      .handle("createProject", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(projects.create(principal, params.orgId, payload, approved(headers))),
        ),
      )
      .handle("getProject", ({ params }) =>
        asCaller((principal) =>
          problems(projects.get(principal, params.projectId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, project: value })),
          ),
        ),
      )
      .handle("updateProject", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(projects.update(principal, params.projectId, payload, approved(headers))),
        ),
      )
      .handle("deleteProject", ({ headers, params }) =>
        asCaller((principal) =>
          settled(projects.delete(principal, params.projectId, approved(headers))),
        ),
      )
      .handle("listUnits", ({ params }) =>
        asCaller((principal) =>
          problems(units.list(principal, params.projectId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, units: value })),
          ),
        ),
      )
      .handle("createUnit", ({ headers, params, payload }) =>
        asCaller((principal) => {
          const primary = {
            action: "unit.create",
            targets: { project: params.projectId },
          } as const;
          const named = referenced("catalog.createUnit", { body: payload });
          return Effect.andThen(
            problems(authorizer.admits(principal, [primary], named)),
            settledOnEngine(
              changes.create(principal, params.projectId, payload, approved(headers), (checks) =>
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
      .handle("updateUnit", ({ headers, params, payload }) =>
        asCaller((principal) => {
          const primary = { action: "unit.update", targets: { unit: params.unitId } } as const;
          const named = referenced("catalog.updateUnit", { body: payload });
          return Effect.andThen(
            problems(authorizer.admits(principal, [primary], named)),
            settledOnEngine(
              changes.update(principal, params.unitId, payload, approved(headers), (checks) =>
                engine.required(principal, [primary, ...checks], named),
              ),
            ),
          ).pipe(concealed(params.unitId));
        }),
      )
      .handle("deleteUnit", ({ headers, params }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              [{ action: "unit.delete", targets: { unit: params.unitId } }],
              Effect.map(changes.remove(principal, params.unitId, approved(headers)), accepted),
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
      .handle("addPort", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(units.addPort(principal, params.unitId, payload, approved(headers))),
        ),
      )
      .handle("updatePort", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(
            units.updatePort(principal, params.unitId, params.portId, payload, approved(headers)),
          ),
        ),
      )
      .handle("removePort", ({ headers, params }) =>
        asCaller((principal) =>
          settled(units.removePort(principal, params.unitId, params.portId, approved(headers))),
        ),
      )
      .handle("listProjectVariables", ({ params }) => listVariables(projectOwner(params.projectId)))
      .handle("editProjectVariables", ({ headers, params, payload }) =>
        editVariables(projectOwner(params.projectId), headers, payload.edits),
      )
      .handle("revealProjectSecret", ({ params }) =>
        revealSecret(projectOwner(params.projectId), params.key),
      )
      .handle("listUnitVariables", ({ params }) => listVariables(unitOwner(params.unitId)))
      .handle("editUnitVariables", ({ headers, params, payload }) =>
        editVariables(unitOwner(params.unitId), headers, payload.edits),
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
      .handle("createRecipe", ({ headers, payload }) =>
        asCaller((principal) => settled(recipes.create(principal, payload, approved(headers)))),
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
      .handle("updateRecipe", ({ headers, params, payload }) =>
        asCaller((principal) =>
          settled(recipes.update(principal, params.recipeId, payload, approved(headers))),
        ),
      )
      .handle("deleteRecipe", ({ headers, params }) =>
        asCaller((principal) =>
          settled(recipes.delete(principal, params.recipeId, approved(headers))),
        ),
      )
      .handle("getNode", () =>
        asCaller((principal) =>
          problems(node.read(principal)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, node: value })),
          ),
        ),
      )
      .handle("getNodeHealth", ({ headers }) =>
        asCaller((principal) =>
          settled(
            health.read(principal, approved(headers)).pipe(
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
