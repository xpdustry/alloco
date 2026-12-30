import { Access, type Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import type { Query } from "effect/ui";

import type { GetFleet } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { type Problem, problemOf } from "../ui/problem.ts";
import type { SelectOption } from "../ui/SelectField.ts";

export interface ScopeChoice {
  readonly scope: Access.Scope;
  readonly kind: "project" | "unit";
  readonly label: string;
  readonly name: string;
  readonly group: string;
}

export interface ScopeChoices {
  readonly choices: ReadonlyArray<ScopeChoice>;
  readonly loading: boolean;
  readonly problem: Problem | null;
}

export const scopeChoicesOf = (fleet: Query.Result<typeof GetFleet>): ScopeChoices => {
  const listed = retainedQueryValue(fleet)?.projects ?? [];
  return {
    choices: [
      ...listed.map(({ project: { id, name } }): ScopeChoice => ({
        scope: Access.projectScope(id),
        kind: "project",
        label: name,
        name,
        group: "Projects",
      })),
      ...listed.flatMap(({ project, units }) =>
        units.map(({ id, name }): ScopeChoice => ({
          scope: Access.unitScope(id),
          kind: "unit",
          label: `${project.name} › ${name}`,
          name,
          group: `Servers in ${project.name}`,
        })),
      ),
    ],
    loading: AsyncResult.isInitial(fleet),
    problem: AsyncResult.isFailure(fleet) ? problemOf(fleet.cause) : null,
  };
};

export const ENTIRE_ORGANISATION = "Entire organisation";

export const scopeSelectOptions = (
  orgId: Ids.OrgId,
  { choices }: ScopeChoices,
): ReadonlyArray<SelectOption> => [
  { value: Access.orgScope(orgId), label: ENTIRE_ORGANISATION },
  ...choices.map(({ scope, label, group }) => ({ value: scope, label, group })),
];

export const scopePhrase = (scope: Access.Scope, { choices }: ScopeChoices) => {
  if (scope === Access.NODE_SCOPE) return "the whole node";
  if (scope.startsWith("org:")) return "the entire organisation";
  return choices.find((each) => each.scope === scope)?.label ?? scope.slice(scope.indexOf(":") + 1);
};
