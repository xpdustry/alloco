import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

import { lasting } from "../api/Mutations.ts";
import { GetUnit, ListUnits } from "../api/queries.ts";
import { ServerClient } from "../api/ServerApi.ts";
import { Problem, problemOf } from "../ui/problem.ts";

export const RecipeVerb = Schema.Literals(["install", "update", "reinstall"]);
export type RecipeVerb = typeof RecipeVerb.Type;

export const RECIPE_RUNS: Readonly<
  Record<RecipeVerb, { readonly label: string; readonly started: string }>
> = {
  install: { label: "Install", started: "Installing" },
  update: { label: "Update", started: "Updating" },
  reinstall: { label: "Reinstall", started: "Reinstalling" },
};

const ENDPOINTS = {
  install: "runInstall",
  update: "runUpdate",
  reinstall: "runReinstall",
} as const satisfies Record<RecipeVerb, string>;

export class RunRecipe extends Command.Service<RunRecipe>()("panel/RunRecipe", {
  args: {
    unitId: Ids.UnitId,
    projectId: Ids.ProjectId,
    name: Schema.String,
    verb: RecipeVerb,
  },
  success: Schema.Struct({ operationId: Ids.OperationId }),
  error: Problem,
  invalidates: ({ unitId, projectId }) => [
    GetUnit.entry({ params: { unitId } }),
    ListUnits.entry({ params: { projectId } }),
  ],
}) {
  static readonly layer = RunRecipe.toLayer(
    Effect.map(
      ServerClient,
      ({ runtime }) =>
        ({ unitId, verb }) =>
          runtime[ENDPOINTS[verb]]({ params: { unitId } }).pipe(Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLasting = lasting(RunRecipe, ({ name, verb }) => ({
    done: `${RECIPE_RUNS[verb].started} ${name}`,
    refused: `Could not ${verb} ${name}`,
  })).pipe(Layer.provide(RunRecipe.layer), Layer.provide(ServerClient.layer));
}
