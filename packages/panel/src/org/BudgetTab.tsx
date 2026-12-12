import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapabilities, useCapability } from "../api/capabilities.ts";
import { orgUsageQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import type { RemoteData } from "../api/remote.ts";
import { useEdit, type SeenRevision } from "../api/seen.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { useOrgUnits } from "../projects/orgUnits.ts";
import { Badge } from "../ui/Badge.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { budgetOf, draftOf } from "./budget.ts";
import {
  BarLegend,
  BudgetBar,
  inkAt,
  ProjectList,
  RESOURCE_ICON,
  RESOURCE_WORD,
  type Ink,
} from "./BudgetBars.tsx";
import { BudgetFields } from "./BudgetFields.tsx";
import { holdersOf, isOver, shortfallOf, suggestedStops } from "./budgetStop.ts";
import { OverLimitPanel, useStopAndSave } from "./BudgetStops.tsx";
import { FormDialog } from "./FormDialog.tsx";
import { PortRangesCard } from "./PortRanges.tsx";
import {
  amountOf,
  amountWithUnit,
  RESOURCES,
  resourceSummaryOf,
  SORTS,
  type OrgUsage,
  type Resource,
  type SortKey,
  type SpecialHold,
  unreadTitle,
} from "./usage.ts";
import { useOrgUsage, type Gap, type ProjectUsage } from "./useOrgUsage.ts";

type Organisation = Schemas["Organisation"];

const useStopToFit = (org: string, budget: Schemas["Budget"] | null) => {
  const usage = useQuery(orgUsageQuery(org)).data?.usage;
  const { rows } = useOrgUnits(org);
  const names = new Map(
    rows.flatMap((row) =>
      (row.units ?? []).map((unit) => [unit.id, { name: unit.name, project: row.project.name }]),
    ),
  );
  const holders = usage === undefined ? [] : holdersOf(usage.holds, names);
  const gates = useCapabilities(
    holders.map((holder) => ({ action: "power.stop", targets: { unit: holder.id } })),
  );
  const [picked, setPicked] = useState<ReadonlyArray<string>>([]);
  const stopping = holders.filter((holder) => picked.includes(holder.id));
  const over =
    usage !== undefined && budget !== null && isOver(shortfallOf(usage.held, budget, []));
  const allowed = (id: string) => gates[holders.findIndex((holder) => holder.id === id)]?.allowed;
  return {
    over,
    holders,
    gates,
    picked,
    stopping,
    shortfall:
      usage === undefined || budget === null ? null : shortfallOf(usage.held, budget, stopping),
    toggle: (id: string) =>
      setPicked(picked.includes(id) ? picked.filter((each) => each !== id) : [...picked, id]),
    suggest: () => {
      if (usage === undefined || budget === null) return;
      const stoppable = holders.filter((holder) => allowed(holder.id) === true);
      setPicked(suggestedStops(usage.held, budget, stoppable));
    },
    forget: (ids: ReadonlyArray<string>) => setPicked(picked.filter((id) => !ids.includes(id))),
  };
};

const useSaveBudget = (
  organisation: Organisation,
  fit: ReturnType<typeof useStopToFit>,
  onClose: () => void,
) => {
  const saving = useStopAndSave(organisation.id);
  const ids = fit.over ? fit.stopping.map((holder) => holder.id) : [];
  const submit = (budget: Schemas["Budget"], revision: SeenRevision) =>
    saving.mutate(
      { stop: ids, budget: { ...budget, revision } },
      {
        onSuccess: ({ outcomes, saved }) => {
          const stopped = [...outcomes].filter(([, outcome]) => outcome.kind === "stopped");
          fit.forget(stopped.map(([id]) => id));
          if (saved) onClose();
        },
      },
    );
  return {
    submit,
    label:
      ids.length === 0
        ? "Save budget"
        : `Stop ${ids.length} ${ids.length === 1 ? "server" : "servers"} & save`,
    pending: saving.isPending,
    error: saving.error,
    outcomes: saving.data?.outcomes,
  };
};

function BudgetDialog({
  organisation,
  onClose,
}: {
  readonly organisation: Organisation;
  readonly onClose: () => void;
}) {
  const edit = useEdit(organisation, (base) => draftOf(base.budget));
  const budget = budgetOf(edit.value);
  const fit = useStopToFit(organisation.id, budget);
  const saving = useSaveBudget(organisation, fit, onClose);
  return (
    <FormDialog
      title="Edit budget"
      description="Shared resource limits across all servers in this organisation. Stopped servers release CPU and memory, while volumes always count toward disk. Set a resource to unlimited to rely only on per-server limits."
      submitLabel={saving.label}
      pending={saving.pending}
      ready={budget !== null && !edit.moved}
      error={saving.error}
      side={fit.over ? "wide" : "center"}
      onSubmit={() => {
        if (budget !== null) saving.submit(budget, edit.revision);
      }}
      onClose={onClose}
    >
      <ChangedSince moved={edit.moved} onRestart={edit.restart} />
      <BudgetFields draft={edit.value} onChange={edit.set} />
      {fit.shortfall === null || !fit.over ? null : (
        <OverLimitPanel
          holders={fit.holders}
          gates={fit.gates}
          picked={fit.picked}
          shortfall={fit.shortfall}
          outcomes={saving.outcomes ?? new Map()}
          onPick={fit.toggle}
          onSuggest={fit.suggest}
        />
      )}
    </FormDialog>
  );
}

function ResourceSection({
  resource,
  usage,
  holdings,
  projectsRead,
  inkOf,
}: {
  readonly resource: Resource;
  readonly usage: OrgUsage;
  readonly holdings: ReadonlyArray<ProjectUsage>;
  readonly projectsRead: boolean;
  readonly inkOf: (project: string) => Ink;
}) {
  const parts = holdings.map((holding) => ({
    id: holding.project.id,
    label: holding.name,
    fig: holding.figs[resource],
  }));
  const summary = resourceSummaryOf(resource, usage, parts, projectsRead);
  return (
    <section className="flex flex-col gap-2.5" aria-label={RESOURCE_WORD[resource]}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="flex items-center gap-1.5 text-sm font-medium">
          <Icon name={RESOURCE_ICON[resource]} className="text-muted-foreground" />
          {RESOURCE_WORD[resource]}
        </h3>
        <span className="text-sm tabular-nums">
          <span className="text-lg font-medium">{amountOf(resource, summary.held)}</span>
          <span className="text-muted-foreground">
            {" "}
            of {summary.budget === null ? "unlimited" : amountWithUnit(resource, summary.budget)}
          </span>
        </span>
      </div>
      <BudgetBar resource={resource} bar={summary.bar} inkOf={inkOf} />
      <BarLegend resource={resource} summary={summary} />
    </section>
  );
}

function GapsBanner({ gaps }: { readonly gaps: ReadonlyArray<Gap> }) {
  const [first] = gaps;
  if (first === undefined) return null;
  return (
    <ProblemBanner
      title={unreadTitle(gaps)}
      hint="Active and available totals come from the node. Allocated limits and live usage omit unreadable resources."
      error={first.error}
      onRetry={() => {
        for (const gap of gaps) gap.retry();
      }}
    />
  );
}

function SpecialHolds({
  org,
  holds,
}: {
  readonly org: string;
  readonly holds: ReadonlyArray<SpecialHold>;
}) {
  if (holds.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 border-t border-border/60 pt-4">
      <h3 className="text-xs font-medium text-muted-foreground">Held by operations</h3>
      <ul aria-label="Held by operations" className="flex flex-col gap-1.5">
        {holds.map((item) => (
          <li
            key={item.key}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge tone="info">{item.workers.length > 0 ? "Running" : "Held"}</Badge>
              {item.unitId === null ? (
                <span className="font-medium">Operation</span>
              ) : (
                <Link
                  to={paths.server(org, item.unitId, "overview")}
                  className="font-medium hover:underline"
                >
                  {item.unitName ?? item.unitId}
                </Link>
              )}
              <span className="text-muted-foreground">{item.reason}</span>
            </div>
            <span className="font-mono text-muted-foreground tabular-nums">
              {amountWithUnit("cpu", item.cpuCores)}, {amountWithUnit("memory", item.memoryBytes)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function BudgetCard({
  organisation,
  usageRead,
  holdings,
  gaps,
  special,
  projectsRead,
  settled,
  inkOf,
}: {
  readonly organisation: Organisation;
  readonly usageRead: RemoteData<OrgUsage>;
  readonly holdings: ReadonlyArray<ProjectUsage>;
  readonly gaps: ReadonlyArray<Gap>;
  readonly special: ReadonlyArray<SpecialHold>;
  readonly projectsRead: boolean;
  readonly settled: boolean;
  readonly inkOf: (project: string) => Ink;
}) {
  const gate = useCapability({ action: "org.setBudget", targets: { org: organisation.id } });
  const [editing, setEditing] = useState(false);
  return (
    <Card>
      <CardHeader
        title="Budget"
        actions={
          <GatedButton gate={gate} size="sm" onClick={() => setEditing(true)}>
            <Icon name="edit" />
            Edit budget
          </GatedButton>
        }
      />
      <CardBody className="flex flex-col gap-6">
        {usageRead.state === "failed" ? (
          <ProblemBanner
            title="Could not load organisation usage"
            error={usageRead.error}
            onRetry={usageRead.retry}
          />
        ) : usageRead.state === "loading" || !settled ? (
          <div className="grid place-items-center p-6">
            <Spinner />
          </div>
        ) : (
          <>
            <GapsBanner gaps={gaps} />
            {RESOURCES.map((resource) => (
              <ResourceSection
                key={resource}
                resource={resource}
                usage={usageRead.data}
                holdings={holdings}
                projectsRead={projectsRead}
                inkOf={inkOf}
              />
            ))}
            <SpecialHolds org={organisation.id} holds={special} />
          </>
        )}
      </CardBody>
      {editing ? (
        <BudgetDialog organisation={organisation} onClose={() => setEditing(false)} />
      ) : null}
    </Card>
  );
}

function ByProjectCard({
  org,
  holdings,
  inkOf,
}: {
  readonly org: string;
  readonly holdings: ReadonlyArray<ProjectUsage>;
  readonly inkOf: (project: string) => Ink;
}) {
  const [sort, setSort] = useState<SortKey>("memory");
  return (
    <Card>
      <CardHeader
        title="By project"
        count={holdings.length}
        actions={
          <Select
            aria-label="Sort by"
            className="w-44"
            value={sort}
            options={SORTS}
            onValueChange={(next) =>
              setSort(SORTS.find((each) => each.value === next)?.value ?? "memory")
            }
          />
        }
      />
      {holdings.length === 0 ? (
        <EmptyState icon="folder" title="No projects yet" />
      ) : (
        <ProjectList org={org} holdings={holdings} inkOf={inkOf} sort={sort} />
      )}
    </Card>
  );
}

const NO_PROJECTS: ReadonlyArray<Schemas["Project"]> = [];

export function BudgetTab({ organisation }: { readonly organisation: Organisation }) {
  const { projects, usageRead, holdings, gaps, special, breakdownSettled } = useOrgUsage(
    organisation.id,
  );
  const order = (projects.data?.projects ?? NO_PROJECTS).map((project) => project.id);
  const inkOf = (project: string) => inkAt(Math.max(0, order.indexOf(project)));
  return (
    <div className="flex flex-col gap-5">
      <BudgetCard
        organisation={organisation}
        usageRead={usageRead}
        holdings={holdings}
        gaps={gaps}
        special={special}
        projectsRead={projects.data !== undefined}
        settled={projects.status !== "pending" && breakdownSettled}
        inkOf={inkOf}
      />
      <PortRangesCard organisation={organisation} />
      <Loaded query={projects}>
        {() => (
          <details className="group">
            <summary className="flex w-fit cursor-pointer items-center gap-2 text-sm text-muted-foreground group-open:mb-3 hover:text-foreground">
              <Icon name="chevronRight" className="group-open:rotate-90" />
              Project breakdown
            </summary>
            <ByProjectCard org={organisation.id} holdings={holdings} inkOf={inkOf} />
          </details>
        )}
      </Loaded>
    </div>
  );
}
