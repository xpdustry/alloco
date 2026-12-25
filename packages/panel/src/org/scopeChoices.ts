import { Access, type Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import type { Component, Query } from "effect/ui";

import type { ListProjects, ListUnits } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { type Problem, problemOf } from "../ui/problem.ts";
import type { SelectOption } from "../ui/SelectField.ts";

type Projects = Query.Result<typeof ListProjects>;
type Units = Component.KeyedResults<typeof ListUnits>;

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

export const unitArgsIn = (projects: Projects) =>
  (retainedQueryValue(projects)?.projects ?? []).map(({ id }) => ({ params: { projectId: id } }));

export const scopeChoicesOf = (projects: Projects, units: Units): ScopeChoices => {
  const listed = retainedQueryValue(projects)?.projects ?? [];
  const reads: ReadonlyArray<AsyncResult.AsyncResult<unknown, unknown>> = [
    projects,
    ...units.map(({ result }) => result),
  ];
  const failed = reads.find((read) => AsyncResult.isFailure(read));
  return {
    choices: [
      ...listed.map(({ id, name }): ScopeChoice => ({
        scope: Access.projectScope(id),
        kind: "project",
        label: name,
        name,
        group: "Projects",
      })),
      ...listed.flatMap((project) =>
        units
          .filter(({ args }) => args.params.projectId === project.id)
          .flatMap(({ result }) => retainedQueryValue(result)?.units ?? [])
          .map(({ id, name }): ScopeChoice => ({
            scope: Access.unitScope(id),
            kind: "unit",
            label: `${project.name} › ${name}`,
            name,
            group: `Servers in ${project.name}`,
          })),
      ),
    ],
    loading:
      AsyncResult.isInitial(projects) ||
      units.length < listed.length ||
      units.some(({ result }) => AsyncResult.isInitial(result)),
    problem: failed === undefined ? null : problemOf(failed.cause),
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
