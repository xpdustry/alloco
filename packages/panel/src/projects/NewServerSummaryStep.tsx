import type { Schemas } from "../api/client.ts";
import { budgetAxes } from "../org/budgetPreview.ts";
import { BudgetPreview } from "../org/BudgetPreview.tsx";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { buildLabel } from "./buildView.ts";
import { CustomizeLink } from "./NewServerBasics.tsx";
import { quick, type Draft } from "./newServerDraft.ts";
import { PortReach, useSharedDependencies } from "./NewServerNetwork.tsx";
import { budgetOf, summaryOf } from "./newServerSummary.ts";
import type { OrgPorts } from "./PortFields.tsx";
import { recipeFactsOf } from "./recipeFacts.ts";

function Budget({
  org,
  body,
  installs,
}: {
  readonly org: string;
  readonly body: Schemas["UnitCreate"];
  readonly installs: boolean;
}) {
  const delta = budgetOf(body, installs);
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">Organisation budget</h3>
      {budgetAxes(delta).length === 0 ? (
        <p className="text-sm text-muted-foreground">CPU and memory are reserved on first start.</p>
      ) : (
        <BudgetPreview org={org} delta={delta} />
      )}
    </section>
  );
}

export function SummaryStep({
  org,
  draft,
  change,
  ports,
  recipe,
  build,
  names,
  body,
  error,
  onCustomize,
}: {
  readonly org: string;
  readonly draft: Draft;
  readonly change: (next: (draft: Draft) => Draft) => void;
  readonly ports: OrgPorts;
  readonly recipe: Schemas["Recipe"] | undefined;
  readonly build: Schemas["Build"] | undefined;
  readonly names: ReadonlyMap<string, string>;
  readonly body: Schemas["UnitCreate"] | string;
  readonly error: unknown;
  readonly onCustomize: () => void;
}) {
  const facts = recipe === undefined ? undefined : recipeFactsOf(recipe.latestRevision.yaml);
  const installs = facts?.installs ?? false;
  const { shared } = useSharedDependencies(org);
  const rows = summaryOf(draft, {
    recipe:
      recipe === undefined
        ? undefined
        : `${recipe.name} (revision ${recipe.latestRevision.number})`,
    build: build === undefined ? undefined : buildLabel(build),
    names: new Map([
      ...names,
      ...shared.map((server) => [server.id, server.from + " / " + server.name] as const),
    ]),
    variables: facts?.variables ?? [],
    installs,
  });
  return (
    <div className="flex flex-col gap-4">
      <PortReach ports={ports} facts={facts} draft={draft} change={change} />
      <div className="grid items-start gap-5 @4xl/form:grid-cols-3 @4xl/form:gap-8">
        <dl className="min-w-0 divide-y @4xl/form:col-span-2">
          {rows.map((row) => (
            <div
              key={row.label}
              className="flex items-baseline gap-2 py-2 first:pt-0 last:pb-0 @sm/form:gap-4"
            >
              <dt className="w-20 shrink-0 text-xs wrap-anywhere text-muted-foreground @sm/form:w-32">
                {row.label}
              </dt>
              <dd
                className={cn(
                  "min-w-0 text-sm wrap-anywhere whitespace-pre-wrap",
                  row.mono === true && "font-mono text-xs",
                )}
              >
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
        <div className="flex min-w-0 flex-col gap-3">
          {typeof body === "string" ? null : <Budget org={org} body={body} installs={installs} />}
          {quick(draft) ? <CustomizeLink onCustomize={onCustomize} /> : null}
        </div>
      </div>
      <ProblemBanner error={error} title="Could not create the server" />
    </div>
  );
}
