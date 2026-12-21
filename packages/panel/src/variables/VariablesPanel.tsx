import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { anyOf, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { recipeQuery, recipeRevisionQuery } from "../api/orgAdmin.ts";
import { remoteOf } from "../api/remote.ts";
import { variablesQuery, type VariableOwner } from "../api/variables.ts";
import { recipeFactsOf, type RecipeVariable } from "../projects/recipeFacts.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, HeaderBar } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { BuiltinVariables } from "./BuiltinVariables.tsx";
import { NO_VARIABLES, useInherited } from "./inherited.ts";
import { type Pending, VariableDialogs, type Writes } from "./VariableDialogs.tsx";
import { type Filter, matchesFilter, VariableFilter } from "./VariableFilter.tsx";
import { VariableTable, type VariableRow } from "./VariableTable.tsx";

type Variable = Schemas["Variable"];
type Definitions = ReadonlyMap<string, RecipeVariable>;

/** The recipe a server runs: its pinned revision, or the latest one before any pin. */
interface UnitRecipe {
  readonly id: string;
  readonly revision: string | null;
}

/** Typed inputs are a convenience: until the recipe reads, values take plain text and the node still checks them. */
const definitionsOf = (yaml: string | undefined): Definitions =>
  new Map(yaml === undefined ? [] : recipeFactsOf(yaml).variables.map((each) => [each.key, each]));

/** What the recipe declares, and the names of the fixed values it runs with: never their values. */
const useDefinitions = (recipe: UnitRecipe | undefined) => {
  const pinned = recipe?.revision ?? null;
  const revision = useQuery({
    ...recipeRevisionQuery(recipe?.id ?? "", pinned ?? ""),
    enabled: recipe !== undefined && pinned !== null,
  });
  const latest = useQuery({
    ...recipeQuery(recipe?.id ?? ""),
    enabled: recipe !== undefined && pinned === null,
  });
  const yaml = pinned === null ? latest.data?.recipe.latestRevision.yaml : revision.data?.yaml;
  return {
    definitions: definitionsOf(yaml),
    fixed: new Set(yaml === undefined ? [] : recipeFactsOf(yaml).fixed),
  };
};

const sourceOf = (owner: VariableOwner, overrides: boolean): VariableRow["source"] => {
  if (owner.kind === "project") return "Project";
  return overrides ? "Override" : "Server";
};

const rowsOf = (
  owner: VariableOwner,
  own: ReadonlyArray<Variable>,
  inherited: ReturnType<typeof useInherited>,
  fixed: ReadonlySet<string>,
) => {
  const projectValues = new Map(inherited.variables.map((variable) => [variable.key, variable]));
  const taken = new Set(own.map((variable) => variable.key));
  const rows: VariableRow[] = own.map((variable) => ({
    variable,
    owner,
    source: sourceOf(owner, projectValues.has(variable.key)),
    hidden: fixed.has(variable.key),
  }));
  for (const variable of inherited.variables) {
    if (!taken.has(variable.key))
      rows.push({
        owner: inherited.owner,
        variable,
        source: "Project",
        hidden: fixed.has(variable.key),
      });
  }
  return { rows, projectValues, taken };
};

const LOADING = { state: "loading" } as const;

export function VariablesPanel({
  owner,
  project,
  recipe,
}: {
  readonly owner: VariableOwner;
  readonly project?: string;
  readonly recipe?: UnitRecipe | undefined;
}) {
  const variables = useQuery(variablesQuery(owner));
  const { definitions, fixed } = useDefinitions(recipe);
  const inherited = useInherited(owner, project);
  const targets = { scope: `${owner.kind}:${owner.id}` };
  const writes: Writes = {
    value: useCapability({ action: "config.write", targets }),
    secret: useCapability({ action: "secret.write", targets }),
  };
  const write = anyOf(writes.value, writes.secret);
  const [pending, setPending] = useState<Pending | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("All");
  const { rows, projectValues, taken } = rowsOf(
    owner,
    variables.data?.variables ?? NO_VARIABLES,
    inherited,
    fixed,
  );
  const name = query.trim().toLowerCase();
  const matches = rows.filter(
    (row) =>
      matchesFilter(filter, row.source, row.variable.kind) &&
      row.variable.key.toLowerCase().includes(name),
  );
  const reset = () => {
    setQuery("");
    setFilter("All");
  };
  const { failure, loading } = inherited;
  return (
    <>
      <Card className="@container min-w-0">
        <HeaderBar className="@max-xl:flex-wrap">
          <h2 className="flex flex-1 items-center gap-2 text-sm font-medium">
            {owner.kind === "unit" ? "Custom variables" : "Variables"}
            {!loading && rows.length > 0 && variables.data !== undefined ? (
              <Badge size="sm" className="tabular-nums" aria-live="polite">
                {matches.length === rows.length
                  ? rows.length
                  : `${matches.length} of ${rows.length}`}
              </Badge>
            ) : null}
          </h2>
          {rows.length > 0 ? (
            <VariableFilter
              rows={rows}
              query={query}
              filter={filter}
              onQuery={setQuery}
              onFilter={setFilter}
            />
          ) : null}
          <GatedButton gate={write} size="toolbar" onClick={() => setPending({ kind: "add" })}>
            <Icon name="plus" />
            Add variable
          </GatedButton>
        </HeaderBar>
        {failure === null ? null : (
          <ProblemBanner
            raised={false}
            className="m-4 mb-0"
            title="Could not load project variables"
            hint="Inherited variables are not shown."
            error={failure.error}
            onRetry={failure.retry}
          />
        )}
        <Remote
          data={loading ? LOADING : remoteOf(variables, (data) => data.variables)}
          retrying={variables.isFetching}
          className="m-4"
        >
          {() => {
            if (rows.length === 0)
              return (
                <EmptyState
                  icon="key"
                  title={owner.kind === "unit" ? "No custom variables yet" : "No variables yet"}
                  className="py-6"
                >
                  {owner.kind === "project"
                    ? "Project variables are shared by all servers in this project."
                    : "Add a variable for this server or set a shared value in the project."}
                </EmptyState>
              );
            if (matches.length === 0)
              return (
                <div className="flex flex-wrap items-center justify-center gap-3 p-5 text-sm text-muted-foreground">
                  <span role="status">No matching variables.</span>
                  <Button size="sm" onClick={reset}>
                    Clear filters
                  </Button>
                </div>
              );
            return (
              <VariableTable
                rows={matches}
                showSource={projectValues.size > 0}
                writes={write.allowed ? writes : null}
                onAct={setPending}
              />
            );
          }}
        </Remote>
        {pending !== null ? (
          <VariableDialogs
            owner={owner}
            writes={writes}
            pending={pending}
            taken={taken}
            definitions={definitions}
            fixed={fixed}
            projectValues={projectValues}
            onClose={() => setPending(null)}
            onSaved={(key, kind) => {
              if (!key.toLowerCase().includes(name)) setQuery("");
              if (!matchesFilter(filter, sourceOf(owner, projectValues.has(key)), kind))
                setFilter("All");
              setPending(null);
            }}
          />
        ) : null}
      </Card>
      {owner.kind === "unit" &&
      variables.data?.builtins !== undefined &&
      variables.data.builtins.length > 0 ? (
        <BuiltinVariables rows={variables.data.builtins} />
      ) : null}
    </>
  );
}
