import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";

import {
  buildQuery,
  buildsOf,
  buildsQuery,
  deployableBuildsQuery,
  isDeployable,
} from "../api/builds.ts";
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
import { ProblemError, withheld } from "../api/problem.ts";
import { allOf, answered, dataOf, remoteOf, type Failure, type RemoteData } from "../api/remote.ts";
import { volumesQuery } from "../api/storage.ts";
import { useSessionDraft } from "../drafts/sessionDraft.ts";
import { Link } from "../navigation/Link.tsx";
import { useHoldsOnNode } from "../navigation/me.ts";
import { navigate, paths, useSearchParam } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { allOf as allGates } from "../org/gates.ts";
import { profileOf } from "../recipes/catalogue.ts";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { denialOf } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Page, ScreenHeading } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { presetOf } from "./AppPresets.ts";
import { buildLabel, sourceName } from "./buildView.ts";
import { GitStep } from "./GitStep.tsx";
import { MobileStepBar } from "./MobileStepBar.tsx";
import { useBuildForm } from "./NewBuildDialog.tsx";
import { BasicsStep, type Change } from "./NewServerBasics.tsx";
import {
  createOf,
  EMPTY,
  isModified,
  fromRecipe,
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
import { SourceStep, useSourceFilter } from "./NewServerSource.tsx";
import { SummaryStep } from "./NewServerSummaryStep.tsx";
import { useOrgUnits } from "./orgUnits.ts";
import { useOrgPorts } from "./PortFields.tsx";
import { ProjectCrumb } from "./ProjectCrumb.tsx";
import { recipeFactsOf, recipeOwnerOf } from "./recipeFacts.ts";
import { DEFAULT_OWNER } from "./volumeCap.ts";

type Recipe = Schemas["Recipe"];

const DEFAULT_RECIPE_OWNER: Owner = { uid: DEFAULT_OWNER, gid: DEFAULT_OWNER };

const ownerFor = (draft: Draft, recipe: Recipe | undefined): Owner | null => {
  if (!fromRecipe(draft)) return userOf(draft);
  if (recipe === undefined) return DEFAULT_RECIPE_OWNER;
  return recipeOwnerOf(recipe.latestRevision.yaml) ?? DEFAULT_RECIPE_OWNER;
};

const factsOf = (recipe: Recipe | undefined) =>
  recipe === undefined ? undefined : recipeFactsOf(recipe.latestRevision.yaml);

const GIT_STEPS = [STEPS[0], { id: "git", title: "Git" }, ...STEPS.slice(1)] as const;

function StepBar({
  steps,
  current,
  reachable,
  onPick,
}: {
  readonly steps: ReadonlyArray<Step | { readonly id: "git"; readonly title: "Git" }>;
  readonly current: number;
  readonly reachable: number;
  readonly onPick: (step: number) => void;
}) {
  if (useIsMobile()) {
    return <MobileStepBar steps={steps} current={current} reachable={reachable} onPick={onPick} />;
  }
  return (
    <nav
      aria-label="Steps"
      className="border-b bg-muted/25 px-2 py-1 @sm/wizard:px-4 @sm/wizard:py-2"
    >
      <ol className="flex items-center">
        {steps.map((step, index) => {
          const active = index === current;
          const done = index < current;
          return (
            <li key={step.id} className="flex flex-auto items-center last:flex-none">
              <Tooltip content={active ? null : step.title}>
                <button
                  type="button"
                  disabled={index > reachable || active}
                  aria-current={active ? "step" : undefined}
                  onClick={() => onPick(index)}
                  className="flex h-9 items-center justify-center gap-1.5 rounded-lg px-1 text-sm font-medium focus-ring enabled:hover:bg-accent disabled:cursor-default @sm/wizard:px-2 pointer-coarse:h-11 pointer-coarse:min-w-9"
                >
                  <span
                    aria-hidden
                    className={cn(
                      "grid size-6 shrink-0 place-items-center rounded-full text-xs font-medium tabular-nums",
                      active
                        ? "bg-brand text-primary-foreground"
                        : done
                          ? "bg-success/15 text-success-foreground"
                          : "border text-muted-foreground",
                    )}
                  >
                    {done ? <Icon name="check" className="size-3.5" /> : index + 1}
                  </span>
                  <span className={cn(!active && "text-muted-foreground @max-xl/wizard:sr-only")}>
                    {step.title}
                  </span>
                </button>
              </Tooltip>
              {index < steps.length - 1 ? (
                <span
                  aria-hidden
                  className={cn(
                    "mx-1 h-px flex-1 @sm/wizard:mx-2",
                    done ? "bg-success/35" : "bg-border",
                  )}
                />
              ) : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

function ResetForm({ onReset }: { readonly onReset: () => void }) {
  const [resetting, setResetting] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        className="text-muted-foreground pointer-coarse:h-10"
        aria-label="Reset form"
        onClick={() => setResetting(true)}
      >
        <Icon name="restart" className="max-md:hidden" /> Reset
      </Button>
      {resetting ? (
        <ConfirmDialog
          title="Reset this form?"
          confirmLabel="Reset form"
          cancelLabel="Keep editing"
          pending={false}
          onClose={() => setResetting(false)}
          onConfirm={onReset}
        >
          This discards the settings you entered for this server.
        </ConfirmDialog>
      ) : null}
    </>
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

type Build = Schemas["Build"];

/** The newest builds, then older ones a server can still run: each once, newest first. */
const withOlderUsable = ([newest = [], usable = []]: ReadonlyArray<ReadonlyArray<Build>>) => {
  const seen = new Set(newest.map((build) => build.id));
  return [...newest, ...usable.filter((build) => !seen.has(build.id))];
};

const useCatalog = (org: string, project: string) => {
  const createBuild = useCapability({ action: "build.create", targets: { project } });
  const buildList = useCapability({ action: "build.list", targets: { project } });
  const recipesRead = remoteOf(useQuery(orgRecipesQuery(org)), (data) => data.recipes);
  const volumes = useQuery(volumesQuery(project)).data;
  // The newest page shows what is building; usable images may sit behind any number of failures.
  const usable = useInfiniteQuery({
    ...deployableBuildsQuery(project),
    enabled: buildList.allowed,
  });
  const reads = allOf([
    remoteOf(
      useQuery({ ...buildsQuery(project), enabled: buildList.allowed }),
      (data) => data.builds,
    ),
    remoteOf(usable, buildsOf),
  ]);
  const buildsRead: RemoteData<ReadonlyArray<Build>> = answered(reads)
    ? { ...reads, data: withOlderUsable(reads.data) }
    : reads;
  return {
    recipesRead,
    recipes: listOf(dataOf(recipesRead)),
    volumes: listOf(volumes?.volumes),
    buildList,
    createBuild,
    buildsRead,
    builds: buildList.allowed ? listOf(dataOf(buildsRead)) : [],
    older: {
      more: buildList.allowed && usable.hasNextPage,
      loading: usable.isFetchingNextPage,
      error: usable.isFetchNextPageError ? usable.error : null,
      load: () => void usable.fetchNextPage(),
    },
  };
};

const namesOf = (
  catalog: ReturnType<typeof useCatalog>,
  rows: ReturnType<typeof useOrgUnits>["rows"],
): ReadonlyMap<string, string> =>
  new Map([
    ...catalog.volumes.map((volume) => [volume.id, volume.name] as const),
    ...catalog.builds.map((build) => [build.id, buildLabel(build)] as const),
    ...rows.flatMap(({ project, units }) =>
      listOf(units).map((unit) => [unit.id, project.name + " / " + unit.name] as const),
    ),
  ]);

const BASICS = STEPS.findIndex((each) => each.id === "basics");

const blockerOf = (step: StepId, problem: string | null, body: unknown) => {
  if (problem !== null || step !== "summary") return problem;
  return typeof body === "string" ? body : null;
};

function Footer({
  step,
  last,
  problem,
  gate,
  creating,
  onBack,
  onNext,
  onCreate,
}: {
  readonly step: number;
  readonly last: boolean;
  readonly problem: string | null;
  readonly gate: Capability;
  readonly creating: boolean;
  readonly onBack: () => void;
  readonly onNext: () => void;
  readonly onCreate: () => void;
}) {
  const blocker = problem ?? (last ? denialOf(gate) : null);
  // Picking a source is the way forward from the first step, so it only says what holds it back.
  if (step === 0 && blocker === null) return null;
  return (
    <div className="wizard-footer">
      {step === 0 ? null : (
        <Button
          variant="ghost"
          className="-ml-2 max-md:min-h-11 pointer-coarse:h-10"
          disabled={creating}
          onClick={onBack}
        >
          <Icon name="chevronLeft" />
          Back
        </Button>
      )}
      {blocker !== null ? (
        <span
          role="status"
          className="flex min-w-0 flex-1 items-start gap-1.5 text-xs wrap-anywhere text-warning-foreground @max-md/wizard:order-first @max-md/wizard:basis-full"
        >
          <Icon name="alert" className="size-4 shrink-0" />
          {blocker}
        </span>
      ) : null}
      {step === 0 ? null : (
        <Button
          className="ml-auto max-md:min-h-11 max-md:flex-1 pointer-coarse:h-10"
          variant={last ? "brand" : "default"}
          disabled={blocker !== null}
          loading={last && creating}
          onClick={(event) => {
            if (!last) onNext();
            // Create takes Next's place: the second click of a double click on Next is not a yes.
            else if (event.detail <= 1) onCreate();
          }}
        >
          {last && !creating ? <Icon name="check" /> : null}
          {last ? "Create server" : "Next"}
          {last ? null : <Icon name="chevronRight" />}
        </Button>
      )}
    </div>
  );
}

/**
 * The build a draft names, read by its own ID and project: no list need hold it. A row a list
 * already shows stands in meanwhile, so a build picked a moment ago is not checked twice.
 */
const useDraftBuild = (project: string, draft: Draft, catalog: ReturnType<typeof useCatalog>) => {
  const listed = catalog.builds.find((each) => each.id === draft.build);
  const read = useQuery({
    ...buildQuery(draft.build),
    enabled: catalog.buildList.allowed && draft.source === "build" && draft.build !== "",
    ...(listed === undefined ? {} : { placeholderData: { cursor: "", build: listed } }),
  });
  // Withheld, the build is not to be had, whatever an earlier read said. Any other failure said
  // nothing of it.
  const gone = read.isError && withheld(read.error);
  const build = !gone && read.data?.build.projectId === project ? read.data.build : undefined;
  const failure: Failure | null =
    read.isError && !gone ? { error: read.error, retry: () => void read.refetch() } : null;
  const deployable =
    failure !== null || (read.data === undefined && !gone)
      ? undefined
      : build !== undefined && isDeployable(build)
        ? [build.id]
        : [];
  return { build, deployable, loading: read.isLoading, failure };
};

const sourceState = (
  draft: Draft,
  catalog: ReturnType<typeof useCatalog>,
  custom: Capability,
  drafted: { readonly loading: boolean; readonly failure: Failure | null },
) => {
  const sourceRead =
    draft.source === "build"
      ? catalog.buildsRead
      : draft.source === "recipe"
        ? catalog.recipesRead
        : undefined;
  const access = draft.source === "build" ? [custom, catalog.buildList] : [];
  const denied = access.find((gate) => !gate.allowed);
  const loading = denied
    ? denied.state === "checking"
    : sourceRead?.state === "loading" || drafted.loading;
  const failed = sourceRead?.state === "failed" || drafted.failure !== null;
  const issue = denied?.reason ?? (failed ? "Retry or choose another source." : null);

  return { issue, loading };
};

const useLinkedRecipe = (
  org: string,
  project: string,
  catalog: ReturnType<typeof useCatalog>,
  ports: ReturnType<typeof useOrgPorts>,
  change: ReturnType<typeof useServerDraft>["change"],
) => {
  const wantedRecipe = useSearchParam("recipe");
  const linked = catalog.recipes.find(
    (each) => each.latestRevision.id === wantedRecipe || each.id === wantedRecipe,
  );
  const appliedRecipe = useRef<string | null>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- seeds the wizard from a ?recipe= link only once recipes and port allocations have loaded, then clears the query param.
  useEffect(() => {
    if (
      wantedRecipe === null ||
      appliedRecipe.current === wantedRecipe ||
      linked === undefined ||
      !ports.ready
    )
      return;
    appliedRecipe.current = wantedRecipe;
    change(() =>
      withRecipe(EMPTY, linked.latestRevision.id, recipeFactsOf(linked.latestRevision.yaml), {
        ranges: listOf(ports.ranges),
        claims: ports.claims,
      }),
    );
    navigate(paths.newServer(org, project), { replace: true });
  }, [wantedRecipe, linked, ports.ready, ports.ranges, ports.claims, change, org, project]);
  return {
    requested: wantedRecipe !== null,
    missing:
      wantedRecipe !== null && linked === undefined && catalog.recipesRead.state !== "loading",
  };
};

const useWizard = (org: string, project: string, custom: Capability) => {
  const catalog = useCatalog(org, project);
  const ports = useOrgPorts(org);
  const { draft, change, set } = useServerDraft(project);
  const drafted = useDraftBuild(project, draft, catalog);
  const [chosen, setStep] = useState<number | null>(null);
  const [choosingGit, setChoosingGit] = useState(false);
  const git = choosingGit && custom.allowed && catalog.createBuild.allowed;
  // The empty draft defaults to an image. Only a pick or an edit makes it a choice.
  const [picked, setPicked] = useState(false);
  const decided = picked || isModified(draft);
  const filter = useSourceFilter({
    recipes: catalog.recipesRead,
    builds: catalog.buildsRead,
    older: catalog.older,
    drafted: drafted.failure,
    createBuild: catalog.createBuild,
    buildList: catalog.buildList,
    custom,
  });
  const link = useLinkedRecipe(org, project, catalog, ports, change);
  const recipe = catalog.recipes.find((each) => each.latestRevision.id === draft.recipe);
  const facts = factsOf(recipe);
  const context: DraftContext = {
    ranges: listOf(ports.ranges),
    claims: ports.claims,
    recipeVariables: listOf(facts?.variables),
    ...(facts === undefined ? {} : { recipeKind: facts.kind }),
    recipesOnly: !custom.allowed,
    offered: dataOf(catalog.recipesRead)?.map((each) => each.latestRevision.id),
    deployable: drafted.deployable,
  };
  const steps = git ? STEPS : stepsOf(draft);
  const start = draft.source === "build" || draft.source === "recipe" ? 1 : 0;
  const { issue, loading } = sourceState(draft, catalog, custom, drafted);
  const reachable = git ? BASICS : issue || !decided ? 0 : reachableStep(draft, context);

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
    decided,
    setPicked,
    git,
    setChoosingGit,
    step: git ? BASICS : Math.min(chosen ?? start, reachable),
    issue,
    filter,
    loading: link.requested || loading,
    missing: link.missing,
    setStep,
    build: drafted.build,
  };
};

type Wizard = ReturnType<typeof useWizard>;

const sourceOf = ({ draft, recipe, build, step }: Wizard, custom: Capability) => {
  if (step === 0) return custom.state === "denied" ? "From a recipe" : undefined;
  switch (draft.source) {
    case "recipe":
      return recipe?.name ?? "Recipe";
    case "preset":
      return presetOf(draft.preset)?.title ?? "Preset";
    case "image":
      return "Custom image";
    case "build":
      return build ? sourceName(build.repository) : "Git build";
  }
};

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
  secrets,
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
  readonly secrets: Capability;
  readonly onCustomize: () => void;
}) {
  const { draft, change, set, recipe, facts, build } = wizard;
  const recipesOnly = useQuery(orgQuery(org)).data?.organisation.recipePolicy.recipesOnly ?? false;
  const admin = useHoldsOnNode("node.orgs");
  // A pick, even of the source already chosen, moves straight on to Basics. Should a gate still
  // hold the source back, the step stays clamped here and the footer says why.
  const select = (next: (previous: Draft) => Draft) => {
    wizard.filter.setQuery("");
    wizard.setPicked(true);
    change(next);
    wizard.setStep(BASICS);
  };
  const steps: Readonly<Record<StepId, () => ReactNode>> = {
    source: () => (
      <SourceStep
        org={org}
        onGit={() => {
          wizard.filter.setQuery("");
          wizard.setChoosingGit(true);
        }}
        filter={wizard.filter}
        portsReady={wizard.ports.ready}
        recipesOnly={recipesOnly}
        admin={admin}
        draft={draft}
        decided={wizard.decided}
        onRecipe={(picked) =>
          select((previous) =>
            withRecipe(
              previous,
              picked.latestRevision.id,
              recipeFactsOf(picked.latestRevision.yaml),
              wizard.context,
            ),
          )
        }
        onPreset={(preset) => select((previous) => withPreset(previous, preset))}
        onImage={() => select(withImage)}
        onBuild={(picked) => select((previous) => withBuild(previous, picked))}
      />
    ),
    basics: () => (
      <BasicsStep
        draft={draft}
        set={set}
        patch={(next) => change((previous) => ({ ...previous, ...next }))}
        usage={usage}
        recipeVariables={listOf(facts?.variables)}
        recipeKind={facts?.kind}
        recipeDescription={recipe && profileOf(recipe.latestRevision).description}
        build={build}
        secrets={secrets}
        onCustomize={onCustomize}
      />
    ),
    resources: () => (
      <ResourcesStep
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
        secrets={secrets}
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

function MobileWizardHeader({
  org,
  project,
  source,
  actions,
}: {
  readonly org: string;
  readonly project: string;
  readonly source?: string | undefined;
  readonly actions?: ReactNode;
}) {
  return (
    <header className="flex min-h-13 items-center gap-1.5 px-1.5 pt-1">
      <Link
        to={paths.project(org, project)}
        aria-label="Back to project"
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground focus-ring active:bg-accent"
      >
        <Icon name="chevronLeft" className="size-5" />
      </Link>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
          <span className="truncate">
            <ProjectCrumb org={org} project={project} />
          </span>
          {source ? (
            <>
              <span aria-hidden>/</span>
              <span className="truncate">{source}</span>
            </>
          ) : null}
        </div>
        <ScreenHeading className="text-base leading-5 font-semibold">New server</ScreenHeading>
      </div>
      {actions}
    </header>
  );
}

function LoadingSource({
  wizard,
  org,
  project,
}: {
  readonly wizard: Wizard;
  readonly org: string;
  readonly project: string;
}) {
  const read = wizard.catalog.recipesRead;
  return (
    <Page
      title="New server"
      eyebrow={<ProjectCrumb org={org} project={project} />}
      compactHeader={useIsMobile() && <MobileWizardHeader org={org} project={project} />}
    >
      {wizard.missing ? (
        <div className="flex flex-col items-start gap-3 max-md:p-4">
          {read.state === "failed" ? (
            <ProblemBanner title="Could not load recipes" error={read.error} onRetry={read.retry} />
          ) : (
            <p className="text-sm">This recipe is no longer available.</p>
          )}
          <Button
            onClick={() => {
              wizard.setStep(0);
              navigate(paths.newServer(org, project), { replace: true });
            }}
          >
            Choose another source
          </Button>
        </div>
      ) : (
        <span
          role="status"
          className="flex items-center gap-2 text-sm text-muted-foreground max-md:p-4"
        >
          <Spinner />
          Loading source…
        </span>
      )}
    </Page>
  );
}

const useServerCreation = (
  org: string,
  project: string,
  body: ReturnType<typeof createOf>,
  gate: Capability,
) => {
  const create = useCreateUnit(project);
  const [made, setMade] = useState<Made | null>(null);
  const submit = () => {
    if (typeof body === "string" || create.isPending || !gate.allowed) return;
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
  return { create, made, setMade, submit };
};

const problemFor = (wizard: Wizard, step: StepId, body: unknown) => {
  if (step === "source" && !wizard.decided) return null;
  return wizard.issue ?? blockerOf(step, stepProblem(step, wizard.draft, wizard.context), body);
};

// Building from a repository adds one step. A ready image picked from history skips it.
const navigationOf = (wizard: Wizard, started: string | undefined) => {
  const builtHere =
    wizard.draft.source === "build" &&
    wizard.draft.build === started &&
    wizard.catalog.createBuild.allowed;
  const extra = wizard.git || builtHere;
  const offset = extra && !wizard.git && wizard.step > 0 ? 1 : 0;
  const go = (index: number) => {
    wizard.filter.setQuery("");
    const git = extra && index === 1;
    wizard.setChoosingGit(git);
    if (!git) wizard.setStep(extra && index > 1 ? index - 1 : index);
  };
  return {
    steps: extra ? GIT_STEPS : wizard.steps,
    current: wizard.step + offset,
    reachable:
      extra && !wizard.git && wizard.reachable > 0 ? wizard.reachable + 1 : wizard.reachable,
    onPick: go,
  };
};

function WizardProgress({
  wizard,
  navigation,
  resettable,
  onReset,
}: {
  readonly wizard: Wizard;
  readonly resettable: boolean;
  readonly navigation: ReturnType<typeof navigationOf>;
  readonly onReset: () => void;
}) {
  return (
    <>
      <span className="text-xs text-muted-foreground tabular-nums max-md:last:pr-2">
        Step {navigation.current + 1} of {navigation.steps.length}
      </span>
      {!wizard.git && isModified(wizard.draft) && resettable ? (
        <ResetForm onReset={onReset} />
      ) : null}
    </>
  );
}

const useStepHeading = (stage: StepId | "git") => {
  const heading = useRef<HTMLHeadingElement>(null);
  const headed = useRef(stage);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- moves focus to the new step's heading, so keyboard and screen reader users start reading there.
  useEffect(() => {
    if (headed.current === stage) return;
    headed.current = stage;
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: "start" });
  }, [stage]);
  return heading;
};

/** Whether the draft explicitly sends a secret variable or secret install value. */
const sendsSecrets = (draft: Draft, facts: Wizard["facts"]) =>
  draft.variables.some((row) => row.secret && row.key.trim() !== "") ||
  (facts?.variables.some((each) => each.secret && (draft.values[each.key] ?? "") !== "") ?? false);

const submitGateOf = (
  gate: Capability,
  secrets: Capability,
  draft: Draft,
  facts: Wizard["facts"],
) => (sendsSecrets(draft, facts) ? allGates([gate, secrets]) : gate);

export function NewServer({ org, project }: { readonly org: string; readonly project: string }) {
  const mobile = useIsMobile();
  const gate = useCapability({ action: "unit.create", targets: { project } });
  const custom = useCapability({ action: "unit.custom", targets: { project } });
  const secrets = useCapability({
    action: "secret.write",
    targets: { scope: `project:${project}` },
  });
  const { usage } = useOrgUsageIfReadable(org);
  const orgUnits = useOrgUnits(org);
  const wizard = useWizard(org, project, custom);
  const { draft, change, context, step, setStep, steps } = wizard;
  const body = createOf(draft, context);
  const submitGate = submitGateOf(gate, secrets, draft, wizard.facts);
  const { create, made, setMade, submit } = useServerCreation(org, project, body, submitGate);
  // Build arguments can contain secrets. Keep them in memory only, even when going Back.
  const editor = useBuildForm(org, project, wizard.git);
  const current = steps[step] ?? STEPS[0];
  const navigation = navigationOf(wizard, editor.create.data?.buildId);
  const heading = useStepHeading(wizard.git ? "git" : current.id);
  const customize = () => {
    change((previous) => ({ ...previous, customize: true }));
    setStep(STEPS.findIndex((each) => each.id === "resources"));
  };
  if (wizard.loading) return <LoadingSource wizard={wizard} org={org} project={project} />;
  const source = wizard.git ? "Git repository" : sourceOf(wizard, custom);
  const names = namesOf(wizard.catalog, orgUnits.rows);
  const actions = (
    <WizardProgress
      wizard={wizard}
      navigation={navigation}
      resettable={!create.isPending}
      onReset={() => {
        if (step === 0) heading.current?.focus();
        wizard.filter.setQuery("");
        change(() => EMPTY);
        editor.reset();
        wizard.setPicked(false);
        setStep(0);
      }}
    />
  );
  return (
    <Page
      eyebrow={<ProjectCrumb org={org} project={project} />}
      title="New server"
      headerClassName="flex-row flex-wrap items-center justify-between gap-2"
      description={!wizard.git && step === 1 && draft.source === "build" ? undefined : source}
      actions={actions}
      compactHeader={
        mobile && (
          <MobileWizardHeader org={org} project={project} source={source} actions={actions} />
        )
      }
    >
      <Card className="@container/wizard relative max-md:grow">
        <StepBar
          {...navigation}
          reachable={create.isPending || editor.create.isPending ? -1 : navigation.reachable}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <h2 ref={heading} tabIndex={-1} className="sr-only scroll-mt-48 outline-none">
            {wizard.git ? "Git repository" : current.title}
          </h2>
          {wizard.git ? (
            <GitStep
              org={org}
              project={project}
              builds={wizard.catalog.builds}
              editor={editor}
              onBack={() => navigation.onPick(0)}
              onPick={(build) => {
                change((previous) => withBuild(previous, build));
                wizard.setChoosingGit(false);
                setStep(BASICS);
              }}
            />
          ) : (
            <>
              <div className="wizard-fields">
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
                  secrets={secrets}
                  onCustomize={customize}
                />
              </div>
              <Footer
                step={step}
                last={step === steps.length - 1}
                problem={problemFor(wizard, current.id, body)}
                gate={submitGate}
                creating={create.isPending}
                onBack={() => navigation.onPick(navigation.current - 1)}
                onNext={() => {
                  wizard.filter.setQuery("");
                  setStep(step + 1);
                }}
                onCreate={submit}
              />
            </>
          )}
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
