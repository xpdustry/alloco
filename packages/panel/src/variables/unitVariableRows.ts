import type { Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";

import type { VariableOwner } from "./unitVariablesApi.ts";

export interface VariableRow {
  readonly variable: Catalog.Variable;
  readonly source: "Server" | "Project" | "Override";
  readonly owner: VariableOwner;
  readonly isFixed: boolean;
}

const sourceOf = (owner: VariableOwner, overrides: boolean): VariableRow["source"] => {
  if (owner.kind === "project") return "Project";
  return overrides ? "Override" : "Server";
};

export const variableRows = (options: {
  readonly owner: VariableOwner;
  readonly inheritedFrom: VariableOwner;
  readonly own: ReadonlyArray<Catalog.Variable>;
  readonly inherited: ReadonlyArray<Catalog.Variable>;
  readonly fixed: ReadonlyArray<string>;
}): ReadonlyArray<VariableRow> => {
  const { own, inherited, fixed } = options;
  const ownKeys = new Set(own.map(({ key }) => key));
  const inheritedKeys = new Set(inherited.map(({ key }) => key));
  return [
    ...own.map((variable) => ({
      variable,
      source: sourceOf(options.owner, inheritedKeys.has(variable.key)),
      owner: options.owner,
      isFixed: fixed.includes(variable.key),
    })),
    ...inherited
      .filter(({ key }) => !ownKeys.has(key))
      .map((variable) => ({
        variable,
        source: "Project" as const,
        owner: options.inheritedFrom,
        isFixed: fixed.includes(variable.key),
      })),
  ].toSorted((a, b) => a.variable.key.localeCompare(b.variable.key));
};

export const VariableFilter = Schema.Literals(["All", "Server", "Project", "Overrides", "Secrets"]);
export type VariableFilter = typeof VariableFilter.Type;

const isIn = (filter: VariableFilter, { source, variable }: VariableRow) => {
  switch (filter) {
    case "All":
      return true;
    case "Secrets":
      return variable.kind === "secret";
    case "Overrides":
      return source === "Override";
    case "Server":
    case "Project":
      return source === filter;
  }
};

export const filteredRows = (
  rows: ReadonlyArray<VariableRow>,
  filter: VariableFilter,
  search: string,
) => {
  const wanted = search.trim().toLowerCase();
  return rows.filter((row) => isIn(filter, row) && row.variable.key.toLowerCase().includes(wanted));
};

export const filterChoices = (rows: ReadonlyArray<VariableRow>, picked: VariableFilter) =>
  VariableFilter.literals
    .map((key) => ({ key, count: rows.filter((row) => isIn(key, row)).length }))
    .filter(
      ({ key, count }) => key === "All" || key === picked || (count > 0 && count < rows.length),
    );
