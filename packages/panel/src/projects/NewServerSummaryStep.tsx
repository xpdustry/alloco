import type { Schemas } from "../api/client.ts";
import { budgetAxes } from "../org/budgetPreview.ts";
import { BudgetPreview } from "../org/BudgetPreview.tsx";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { buildLabel } from "./buildView.ts";
import { CustomizeLink } from "./NewServerBasics.tsx";
import { quick, type Draft } from "./newServerDraft.ts";
import { PortReach } from "./NewServerNetwork.tsx";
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
      <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Budget</h3>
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
  const problem = typeof body === "string" ? body : null;
  const facts = recipe === undefined ? undefined : recipeFactsOf(recipe.latestRevision.yaml);
  const installs = facts?.installs ?? false;
  const rows = summaryOf(draft, {
    recipe:
      recipe === undefined
        ? undefined
        : `${recipe.name} (revision ${recipe.latestRevision.number})`,
    build: build === undefined ? undefined : buildLabel(build),
    names,
    variables: facts?.variables ?? [],
    installs,
  });
  return (
    <div className="flex flex-col gap-4">
      {problem === null ? null : (
        <p className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm">
          <Icon name="alert" className="text-warning" />
          {problem}
        </p>
      )}
      <PortReach ports={ports} draft={draft} change={change} />
      <dl className="divide-y rounded-lg border">
        {rows.map((row) => (
          <div key={row.label} className="flex flex-col gap-1 px-4 py-2.5 sm:flex-row sm:gap-4">
            <dt className="text-xs text-muted-foreground sm:w-40 sm:shrink-0 sm:pt-0.5">
              {row.label}
            </dt>
            <dd
              className={cn(
                "min-w-0 text-sm break-words",
                row.mono === true && "font-mono text-xs sm:pt-0.5",
              )}
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
      {quick(draft) ? <CustomizeLink onCustomize={onCustomize} /> : null}
      {typeof body === "string" ? null : <Budget org={org} body={body} installs={installs} />}
      <ProblemBanner error={error} title="Could not create the server" />
    </div>
  );
}
