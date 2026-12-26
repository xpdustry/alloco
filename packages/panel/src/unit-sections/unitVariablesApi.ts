import { Catalog, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { lasting } from "../api/Mutations.ts";
import { live, tracked } from "../api/tracked.ts";
import {
  CodedProblem,
  codedProblemOf,
  UnitSectionsClient,
  unitSectionsContract,
} from "./unitSectionsApi.ts";

const catalog = { ...unitSectionsContract, group: "catalog" } as const;

export class ListUnitVariables extends UiHttpApi.QueryService<ListUnitVariables>()(
  "panel/ListUnitVariables",
  { ...catalog, endpoint: "listUnitVariables", ...live },
) {
  static readonly layerLive = tracked(ListUnitVariables, {
    shape: "list",
    topics: ["variables", "port", "domain", "unit"],
    ids: ({ variables }, { params }) => [params.unitId, ...variables.map(({ id }) => id)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListUnitVariables.layer));
}

export class ListProjectVariables extends UiHttpApi.QueryService<ListProjectVariables>()(
  "panel/ListProjectVariables",
  { ...catalog, endpoint: "listProjectVariables", ...live },
) {
  static readonly layerLive = tracked(ListProjectVariables, {
    shape: "list",
    topics: ["variables"],
    ids: ({ variables }, { params }) => [params.projectId, ...variables.map(({ id }) => id)],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ListProjectVariables.layer));
}

const VariableChange = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("set"),
    key: Schema.String,
    kind: Catalog.VariableKind,
    value: Schema.Redacted(Schema.String),
    revision: Catalog.Variable.fields.revision.pipe(Schema.NullOr),
  }),
  Schema.Struct({
    op: Schema.Literal("generate"),
    key: Schema.String,
    revision: Catalog.Variable.fields.revision.pipe(Schema.NullOr),
  }),
  Schema.Struct({
    op: Schema.Literal("remove"),
    key: Schema.String,
    revision: Catalog.Variable.fields.revision,
  }),
]);

export const VariableOwner = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("unit"), id: Ids.UnitId }),
  Schema.Struct({ kind: Schema.Literal("project"), id: Ids.ProjectId }),
]);
export type VariableOwner = typeof VariableOwner.Type;

export class EditVariable extends Command.Service<EditVariable>()("panel/EditVariable", {
  args: { owner: VariableOwner, change: VariableChange },
  success: Schema.Void,
  error: CodedProblem,
  invalidates: ({ owner }) =>
    owner.kind === "unit"
      ? [ListUnitVariables.entry({ params: { unitId: owner.id } })]
      : [ListProjectVariables.entry({ params: { projectId: owner.id } })],
}) {
  static readonly layer = EditVariable.toLayer(
    Effect.gen(function* () {
      const { catalog: variables } = yield* UnitSectionsClient;
      return ({ owner, change }) => {
        const payload = {
          edits: [
            change.op === "set" ? { ...change, value: Redacted.value(change.value) } : change,
          ],
        };
        return (
          owner.kind === "unit"
            ? variables.editUnitVariables({ params: { unitId: owner.id }, payload })
            : variables.editProjectVariables({ params: { projectId: owner.id }, payload })
        ).pipe(Effect.asVoid, Effect.mapError(codedProblemOf));
      };
    }),
  );
  static readonly layerLasting = lasting(EditVariable, ({ change: { key, op } }) => ({
    done: op === "remove" ? `${key} removed` : `${key} saved`,
    refused: `Could not ${op === "remove" ? "remove" : "save"} ${key}`,
  })).pipe(Layer.provide(EditVariable.layer));
}

export class RevealSecret extends Command.Service<RevealSecret>()("panel/RevealSecret", {
  args: { owner: VariableOwner, key: Schema.String },
  success: Schema.Redacted(Schema.String),
  error: CodedProblem,
}) {
  static readonly layer = RevealSecret.toLayer(
    Effect.gen(function* () {
      const { catalog: variables } = yield* UnitSectionsClient;
      return ({ owner, key }) =>
        (owner.kind === "unit"
          ? variables.revealUnitSecret({ params: { unitId: owner.id, key } })
          : variables.revealProjectSecret({ params: { projectId: owner.id, key } })
        ).pipe(
          Effect.mapBoth({
            onSuccess: ({ value }) => Redacted.make(value),
            onFailure: codedProblemOf,
          }),
        );
    }),
  );
}

export const UnitVariablesApiLive = Layer.mergeAll(
  ListUnitVariables.layerLive,
  ListProjectVariables.layerLive,
  EditVariable.layerLasting,
  RevealSecret.layer,
);
