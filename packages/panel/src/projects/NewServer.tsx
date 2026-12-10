import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { buildsQuery } from "../api/builds.ts";
import { useCapability, type Capability } from "../api/capabilities.ts";
import {
  orgQuery,
  orgRecipesQuery,
  useOrgUsageIfReadable,
  unitQuery,
  useCreateUnit,
} from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { operationQuery } from "../api/operations.ts";
import { ProblemError } from "../api/problem.ts";
import { dataOf, remoteOf, answered } from "../api/remote.ts";
import { volumesQuery } from "../api/storage.ts";
import { useSessionDraft } from "../drafts/sessionDraft.ts";
import { useHoldsOnNode } from "../navigation/me.ts";
import { navigate, paths, useSearchParam } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { denialOf } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Page } from "../ui/Page.tsx";
import { buildLabel } from "./buildView.ts";
import { BasicsStep, type Change } from "./NewServerBasics.tsx";
import {
  createOf,
  EMPTY,
  isModified,
  kindOf,
  newServerDrafts,
  reachableStep,
  stepProblem,
  stepsOf,
  STEPS,
  userOf,
  withBuild,
  withImage,
  withPreset,
  withRecipe,
  type Draft,
  type DraftContext,
  type Owner,
  type Step,
  type StepId,
} from "./newServerDraft.ts";
import { NetworkStep } from "./NewServerNetwork.tsx";
import { ResourcesStep } from "./NewServerResources.tsx";
import { SourceStep } from "./NewServerSource.tsx";
import { SummaryStep } from "./NewServerSummaryStep.tsx";
import { useOrgUnits } from "./orgUnits.ts";
import { useOrgPorts } from "./PortFields.tsx";
import { ProjectCrumb } from "./ProjectCrumb.tsx";
import { recipeFactsOf, recipeOwnerOf } from "./recipeFacts.ts";
import { DEFAULT_OWNER } from "./volumeCap.ts";

type Recipe = Schemas["Recipe"];

const DEFAULT_RECIPE_OWNER: Owner = { uid: DEFAULT_OWNER, gid: DEFAULT_OWNER };

const ownerFor = (draft: Draft, recipe: Recipe | undefined): Owner | null => {
  if (kindOf(draft) === "app") return userOf(draft);
  if (recipe === undefined) return DEFAULT_RECIPE_OWNER;
  return recipeOwnerOf(recipe.latestRevision.yaml) ?? DEFAULT_RECIPE_OWNER;
};

const factsOf = (recipe: Recipe | undefined) =>
  recipe === undefined ? undefined : recipeFactsOf(recipe.latestRevision.yaml);

type Mark = "current" | "done" | "next";

const MARKS: Readonly<Record<Mark, string>> = {
  current: "border-primary bg-primary text-primary-foreground",
  done: "border-success/40 bg-success/15 text-success-foreground",
  next: "bg-background text-muted-foreground",
};

function StepItem({
  step,
  index,
  last,
  mark,
  open,
  onPick,
}: {
  readonly step: Step;
  readonly index: number;
  readonly last: boolean;
  readonly mark: Mark;
  readonly open: boolean;
  readonly onPick: () => void;
}) {
  return (
    <li className="relative flex min-w-0 items-center gap-2 max-md:flex-1 max-md:last:flex-none md:block md:pb-6 md:last:pb-0">
      {last ? null : (
        <span
          aria-hidden
          className={cn(
            "h-px flex-1 md:absolute md:top-8 md:bottom-0 md:left-3.5 md:h-auto md:w-px",
            mark === "done" ? "bg-success/50" : "bg-border",
          )}
        />
      )}
      <button
        type="button"
        disabled={!open}
        aria-current={mark === "current" ? "step" : undefined}
        onClick={onPick}
        className="flex min-w-0 items-start gap-3 rounded-md text-left focus-ring enabled:hover:opacity-80 disabled:cursor-default max-md:order-first md:w-full"
      >
        <span
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-medium tabular-nums",
            MARKS[mark],
          )}
        >
          {mark === "done" ? <Icon name="check" className="size-3.5" /> : index + 1}
        </span>
        <span className="min-w-0 pt-0.5 max-md:sr-only">
          <span className="block truncate text-sm font-medium">{step.title}</span>
          <span className="block truncate text-xs text-muted-foreground">{step.description}</span>
        </span>
      </button>
    </li>
  );
}

const markOf = (index: number, current: number): Mark => {
  if (index === current) return "current";
  return index < current ? "done" : "next";
};

function StepBar({
  steps,
  current,
  reachable,
  onPick,
}: {
  readonly steps: ReadonlyArray<Step>;
  readonly current: number;
  readonly reachable: number;
  readonly onPick: (step: number) => void;
}) {
  return (
    <nav
      aria-label="Steps"
      className="border-b bg-muted/30 p-4 md:w-60 md:shrink-0 md:border-r md:border-b-0 md:p-6"
    >
      <ol className="flex items-center gap-2 md:flex-col md:items-stretch md:gap-0">
        {steps.map((step, index) => (
          <StepItem
            key={step.id}
            step={step}
            index={index}
            last={index === steps.length - 1}
            mark={markOf(index, current)}
            open={index <= reachable && index !== current}
            onPick={() => onPick(index)}
          />
        ))}
      </ol>
    </nav>
  );
}

const useServerDraft = (project: string) => {
  const [draft, setDraft] = useSessionDraft(newServerDrafts, project, EMPTY);
  // Functional update ensures dialogs (e.g. creating a volume) merge into the latest draft.
  const change = (next: (draft: Draft) => Draft) => setDraft(next);
  const set: Change = (key, value) => change((previous) => ({ ...previous, [key]: value }));
  return { draft, change, set };
};

const listOf = <T,>(list: ReadonlyArray<T> | undefined): ReadonlyArray<T> => list ?? [];

const useCatalog = (org: string, project: string) => {
  const buildList = useCapability({ action: "build.list", targets: { project } });
  const recipesRead = remoteOf(useQuery(orgRecipesQuery(org)), (data) => data.recipes);
  const volumes = useQuery(volumesQuery(project)).data;
  const builds = useQuery({ ...buildsQuery(project), enabled: buildList.allowed }).data;
  return {
    recipesRead,
    recipes: listOf(dataOf(recipesRead)),
    volumes: listOf(volumes?.volumes),
    builds: listOf(builds?.builds),
  };
};

const namesOf = (
  catalog: ReturnType<typeof useCatalog>,
  units: ReadonlyArray<Schemas["Unit"]>,
): ReadonlyMap<string, string> =>
  new Map([
    ...catalog.volumes.map((volume) => [volume.id, volume.name] as const),
    ...catalog.builds.map((build) => [build.id, buildLabel(build)] as const),
    ...units.map((unit) => [unit.id, unit.name] as const),
  ]);

const blockerOf = (step: StepId, problem: string | null, body: unknown) => {
  if (problem !== null || step !== "summary") return problem;
  return typeof body === "string" ? body : null;
};

/** One primary button across steps, so focus stays on it as Next turns into Create. */
function Footer({
  step,
  last,
  problem,
  modified,
  gate,
  creating,
  onBack,
  onNext,
  onReset,
  onCreate,
}: {
  readonly step: number;
  readonly last: boolean;
  readonly problem: string | null;
  readonly modified: boolean;
  readonly gate: Capability;
  readonly creating: boolean;
  readonly onBack: () => void;
  readonly onNext: () => void;
  readonly onReset: () => void;
  readonly onCreate: () => void;
}) {
  const blocker = problem ?? (last ? denialOf(gate) : null);
  return (
    <div className="flex flex-wrap items-center gap-3 border-t px-4 py-3 md:px-6">
      <Button variant="ghost" disabled={step === 0 || creating} onClick={onBack}>
        <Icon name="chevronLeft" />
        Back
      </Button>
      {modified ? (
        <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={onReset}>
          <Icon name="restart" />
          Reset form
        </Button>
      ) : null}
      <span role="status" className="ml-auto min-w-0 text-right text-xs text-muted-foreground">
        {blocker}
      </span>
      <Button
        variant="default"
        disabled={blocker !== null}
        loading={last && creating}
        onClick={last ? onCreate : onNext}
      >
        {last && !creating ? <Icon name="check" /> : null}
        {last ? "Create server" : "Next"}
        {last ? null : <Icon name="chevronRight" />}
      </Button>
    </div>
  );
}

const useWizard = (org: string, project: string, custom: Capability) => {
  const catalog = useCatalog(org, project);
  const ports = useOrgPorts(org);
  const { draft, change, set } = useServerDraft(project);
  const wantedRecipe = useSearchParam("recipe");
  const appliedRecipe = useRef<string | null>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- seeds the wizard from a ?recipe= link only once recipes and port allocations have loaded, then clears the query param.
  useEffect(() => {
    if (
      wantedRecipe === null ||
      appliedRecipe.current === wantedRecipe ||
      !answered(catalog.recipesRead) ||
      !ports.ready
    ) {
      return;
    }
    appliedRecipe.current = wantedRecipe;
    const picked = catalog.recipes.find(
      (each) => each.latestRevision.id === wantedRecipe || each.id === wantedRecipe,
    );
    if (picked !== undefined) {
      change(() =>
        withRecipe(EMPTY, picked.latestRevision.id, recipeFactsOf(picked.latestRevision.yaml), {
          ranges: listOf(ports.ranges),
          claims: ports.claims,
        }),
      );
    }
    navigate(paths.newServer(org, project), { replace: true });
  }, [
    wantedRecipe,
    catalog.recipesRead,
    catalog.recipes,
    ports.ready,
    ports.ranges,
    ports.claims,
    change,
    org,
    project,
  ]);
  const recipe = catalog.recipes.find((each) => each.latestRevision.id === draft.recipe);
  const facts = factsOf(recipe);
  const context: DraftContext = {
    ranges: listOf(ports.ranges),
    claims: ports.claims,
    recipeVariables: listOf(facts?.variables),
    recipesOnly: !custom.allowed,
    offered: dataOf(catalog.recipesRead)?.map((each) => each.latestRevision.id),
  };
  const steps = stepsOf(draft);
  const reachable = reachableStep(draft, context);
  const [chosen, setStep] = useState(0);
  return {
    steps,
    catalog,
    ports,
    draft,
    change,
    set,
    recipe,
    facts,
    context,
    reachable,
    step: Math.min(chosen, reachable),
    setStep,
    build: catalog.builds.find((each) => each.id === draft.build),
  };
};

type Wizard = ReturnType<typeof useWizard>;

function StepBody({
  org,
  project,
  id,
  wizard,
  usage,
  orgUnits,
  names,
  body,
  created,
  custom,
  onCustomize,
}: {
  readonly org: string;
  readonly project: string;
  readonly id: StepId;
  readonly wizard: Wizard;
  readonly usage: Schemas["OrganisationUsage"] | undefined;
  readonly orgUnits: ReturnType<typeof useOrgUnits>;
  readonly names: ReadonlyMap<string, string>;
  readonly body: ReturnType<typeof createOf>;
  readonly created: unknown;
  readonly custom: Capability;
  readonly onCustomize: () => void;
}) {
  const { draft, change, set, recipe, facts, build } = wizard;
  const recipesOnly = useQuery(orgQuery(org)).data?.organisation.recipePolicy.recipesOnly ?? false;
  const admin = useHoldsOnNode("node", "write");
  const steps: Readonly<Record<StepId, () => ReactNode>> = {
    source: () => (
      <SourceStep
        org={org}
        project={project}
        recipes={wizard.catalog.recipesRead}
        custom={custom}
        recipesOnly={recipesOnly}
        admin={admin}
        draft={draft}
        onRecipe={(picked) =>
          change((previous) =>
            withRecipe(
              previous,
              picked.latestRevision.id,
              recipeFactsOf(picked.latestRevision.yaml),
              wizard.context,
            ),
          )
        }
        onPreset={(preset) => change((previous) => withPreset(previous, preset))}
        onImage={() => change(withImage)}
        onBuild={(picked) => change((previous) => withBuild(previous, picked))}
      />
    ),
    basics: () => (
      <BasicsStep
        draft={draft}
        set={set}
        patch={(next) => change((previous) => ({ ...previous, ...next }))}
        usage={usage}
        recipeVariables={listOf(facts?.variables)}
        build={build}
        onCustomize={onCustomize}
      />
    ),
    resources: () => (
      <ResourcesStep
        org={org}
        project={project}
        usage={usage}
        owner={ownerFor(draft, recipe)}
        draft={draft}
        change={change}
      />
    ),
    network: () => (
      <NetworkStep
        org={org}
        ports={wizard.ports}
        orgUnits={orgUnits}
        facts={facts}
        draft={draft}
        change={change}
      />
    ),
    summary: () => (
      <SummaryStep
        org={org}
        draft={draft}
        change={change}
        ports={wizard.ports}
        recipe={recipe}
        build={build}
        names={names}
        body={body}
        error={created}
        onCustomize={onCustomize}
      />
    ),
  };
  return steps[id]();
}

interface Made {
  readonly unit: string;
  readonly name: string;
  readonly operation: string;
}

function Creating({
  org,
  made,
  onBack,
}: {
  readonly org: string;
  readonly made: Made;
  readonly onBack: () => void;
}) {
  const state = useQuery(operationQuery(made.operation)).data?.operation.state;
  const ended = state === "failed" || state === "cancelled";
  const server = useQuery({ ...unitQuery(made.unit), enabled: ended, retry: false });
  const undone = server.error instanceof ProblemError && server.error.status === 404;
  const open = () => navigate(paths.server(org, made.unit));
  return (
    <Dialog
      open
      onClose={undone ? onBack : open}
      side="right"
      title={<span className="wrap-anywhere">Setup for {made.name}</span>}
      description={
        undone
          ? "Setup failed. The server was removed."
          : "Setup continues if you close this dialog."
      }
      footer={
        undone ? (
          <Button onClick={onBack}>Back to form</Button>
        ) : (
          <Button onClick={open}>Open server</Button>
        )
      }
    >
      <OperationDetail operation={made.operation} />
    </Dialog>
  );
}

export function NewServer({ org, project }: { readonly org: string; readonly project: string }) {
  const gate = useCapability({ action: "unit.create", targets: { project } });
  const custom = useCapability({ action: "unit.custom", targets: { project } });
  const { usage } = useOrgUsageIfReadable(org);
  const orgUnits = useOrgUnits(org);
  const wizard = useWizard(org, project, custom);
  const { draft, change, context, step, setStep, steps } = wizard;
  const create = useCreateUnit(project);
  const [made, setMade] = useState<Made | null>(null);
  const current = steps[step] ?? STEPS[0];
  const body = createOf(draft, context);
  const heading = useRef<HTMLHeadingElement>(null);
  const headed = useRef(current.id);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- moves focus to the new step's heading, so keyboard and screen reader users start reading there.
  useEffect(() => {
    if (headed.current === current.id) return;
    headed.current = current.id;
    heading.current?.focus();
  }, [current.id]);
  const customize = () => {
    change((previous) => ({ ...previous, customize: true }));
    setStep(STEPS.findIndex((each) => each.id === "resources"));
  };
  const submit = () => {
    if (typeof body === "string") return;
    create.mutate(body, {
      onSuccess: (answer) => {
        newServerDrafts.write(project, null);
        if (answer === undefined) {
          navigate(paths.project(org, project));
        } else if (answer.operationId === null) {
          navigate(paths.server(org, answer.unit.id));
        } else {
          setMade({ unit: answer.unit.id, name: answer.unit.name, operation: answer.operationId });
        }
      },
    });
  };
  const names = namesOf(
    wizard.catalog,
    orgUnits.rows.flatMap((row) => listOf(row.units)),
  );
  return (
    <Page
      eyebrow={<ProjectCrumb org={org} project={project} />}
      title="New server"
      description={custom.allowed ? "Recipe, image or Git build" : "From a recipe"}
    >
      <Card className="md:flex-row">
        <StepBar steps={steps} current={step} reachable={wizard.reachable} onPick={setStep} />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex flex-1 flex-col gap-4 p-4 md:p-6">
            <div>
              <p className="text-xs text-muted-foreground tabular-nums">
                Step {step + 1} of {steps.length}
              </p>
              <h2 ref={heading} tabIndex={-1} className="font-medium outline-none">
                {current.title}
              </h2>
            </div>
            <StepBody
              org={org}
              project={project}
              id={current.id}
              wizard={wizard}
              usage={usage}
              orgUnits={orgUnits}
              names={names}
              body={body}
              created={create.error}
              custom={custom}
              onCustomize={customize}
            />
          </div>
          <Footer
            step={step}
            last={step === steps.length - 1}
            problem={blockerOf(current.id, stepProblem(current.id, draft, context), body)}
            modified={isModified(draft)}
            gate={gate}
            creating={create.isPending}
            onBack={() => setStep(step - 1)}
            onNext={() => setStep(step + 1)}
            onReset={() => {
              change(() => EMPTY);
              setStep(0);
            }}
            onCreate={submit}
          />
        </div>
      </Card>
      {made === null ? null : (
        <Creating
          org={org}
          made={made}
          onBack={() => {
            newServerDrafts.write(project, draft);
            setMade(null);
          }}
        />
      )}
    </Page>
  );
}
