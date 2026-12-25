import type { Access, Builds, Catalog, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { Component, Query } from "effect/ui";

import { bothOf, type Gate, gateOf } from "../account/shared/accessGates.ts";
import type { ListProjects, ListRecipes, ListUnits } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import type {
  CheckAccess,
  GetOrganisation,
  GetOrganisationUsage,
  GetProject,
  ListPorts,
  ListShares,
  ListVolumes,
} from "../api/sharedQueries.ts";
import { type RecipeFacts, revisionFacts } from "../recipes/recipeFacts.ts";
import { type Problem, problemOf } from "../ui/problem.ts";
import { pickGroups, sharedServers } from "../unit-sections/serverPicks.ts";
import { buildLabel, sourceName } from "./buildSourceView.ts";
import { isDeployableBuild } from "./buildStates.ts";
import {
  isModified,
  presetOf,
  reachableStep,
  type ServerContext,
  serverCreateOf,
  type ServerDraft,
  ServerStep,
  serverSteps,
  stepProblem,
} from "./createServerDraft.ts";
import { type GetBuild, type ListBuilds, PAGE } from "./projectsRecipesApi.ts";
import type { FailedSource } from "./serverSourceStep.ts";

export const WizardStage = Schema.Union([ServerStep, Schema.Literal("git")]);
export type WizardStage = typeof WizardStage.Type;

type Many<P, R> = ReadonlyArray<{ readonly args: { readonly params: P }; readonly result: R }>;

type BuildPages = AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<Builds.Build> }, Problem>;

export interface WizardReads {
  readonly project: Query.Result<typeof GetProject>;
  readonly org: Query.Result<typeof GetOrganisation>;
  readonly recipes: Query.Result<typeof ListRecipes>;
  readonly volumes: Query.Result<typeof ListVolumes>;
  readonly usage: Query.Result<typeof GetOrganisationUsage>;
  readonly shares: Query.Result<typeof ListShares>;
  readonly projects: Query.Result<typeof ListProjects>;
  readonly units: Many<{ readonly projectId: Ids.ProjectId }, Query.Result<typeof ListUnits>>;
  readonly ports: Many<{ readonly unitId: Ids.UnitId }, Query.Result<typeof ListPorts>>;
  readonly newest: BuildPages;
  readonly usable: AsyncResult.AsyncResult<Component.InfiniteData<typeof ListBuilds>, Problem>;
  readonly build: Query.Result<typeof GetBuild>;
  readonly access: Query.Result<typeof CheckAccess>;
  readonly orgAccess: Query.Result<typeof CheckAccess>;
}

export interface WizardState {
  readonly draft: ServerDraft;
  readonly step: ServerStep | null;
  readonly picked: boolean;
  readonly git: boolean;
  readonly started: Ids.BuildId | null;
}

export const projectChecks = (projectId: Ids.ProjectId) => {
  const targets = { project: projectId };
  return {
    create: { action: "unit.create", targets },
    custom: { action: "unit.custom", targets },
    listBuilds: { action: "build.list", targets },
    createBuild: { action: "build.create", targets },
    secrets: { action: "secret.write", targets },
    createVolume: { action: "volume.create", targets },
  } as const satisfies Record<string, Access.Check>;
};

export const orgChecks = (orgId: Ids.OrgId) => {
  const targets = { org: orgId };
  return {
    addRange: { action: "org.addPortRange", targets },
    shares: { action: "share.list", targets },
    recipes: { action: "org.setRecipePolicy", targets },
  } as const satisfies Record<string, Access.Check>;
};

const isUnread = (result: { readonly _tag: string }) => result._tag === "Initial";

const GIT = { id: "git", title: "Git" } as const;

const problemIn = <A, E>(read: AsyncResult.AsyncResult<A, E>) =>
  AsyncResult.isFailure(read) ? problemOf(read.cause) : null;

const failed = <A, E>(
  title: string,
  read: AsyncResult.AsyncResult<A, E>,
): ReadonlyArray<FailedSource> => {
  const problem = problemIn(read);
  return problem === null || retainedQueryValue(read) !== null ? [] : [{ title, problem }];
};

const WITHHELD: ReadonlySet<number | null> = new Set([403, 404]);

/** The newest page of builds, then older ones a server can still run, each once. The Builds tab may have loaded more. */
const buildsOf = ({ newest, usable }: WizardReads) => {
  const recent = (retainedQueryValue(newest)?.items ?? []).slice(0, PAGE);
  const seen = new Set(recent.map(({ id }) => id));
  return [
    ...recent,
    ...(retainedQueryValue(usable)?.items ?? []).filter(({ id }) => !seen.has(id)),
  ];
};

/** The build a draft names. A list that holds it answers until its own read does. */
const draftBuildOf = (
  projectId: Ids.ProjectId,
  draft: ServerDraft,
  reads: WizardReads,
  listed: ReadonlyArray<Builds.Build>,
) => {
  const nothing = { build: null, available: null, loading: false, problem: null };
  if (draft.source !== "build" || draft.buildId === null) return nothing;
  const problem = problemIn(reads.build);
  if (problem !== null && WITHHELD.has(problem.status)) return { ...nothing, available: false };
  const read = retainedQueryValue(reads.build)?.build;
  const known = read?.id === draft.buildId ? read : listed.find(({ id }) => id === draft.buildId);
  const build = known?.projectId === projectId ? known : null;
  if (problem !== null) return { ...nothing, build, problem };
  return known === undefined
    ? { ...nothing, loading: true }
    : { ...nothing, build, available: build !== null && isDeployableBuild(build) };
};

const sendsSecrets = (draft: ServerDraft, facts: RecipeFacts | null) =>
  draft.variables.some(({ key, secret }) => secret && Str.isNonEmpty(key.trim())) ||
  (facts?.variables.some(({ key, secret }) => {
    const value = draft.values[key];
    return secret && value !== undefined && Str.isNonEmpty(Redacted.value(value));
  }) ??
    false);

const roomOf = ({ org, ports }: WizardReads) => ({
  ranges: (retainedQueryValue(org)?.organisation.portRanges ?? []).map(({ fromPort, toPort }) => ({
    fromPort,
    toPort,
  })),
  claims: ports.flatMap(
    ({ result }) =>
      retainedQueryValue(result)?.ports.flatMap(({ hostPort, protocol }) =>
        hostPort === null ? [] : [{ hostPort, protocol }],
      ) ?? [],
  ),
});

export const portsSettled = ({ org, projects, units, ports }: WizardReads) =>
  !isUnread(org) &&
  !isUnread(projects) &&
  !units.some(({ result }) => isUnread(result)) &&
  !ports.some(({ result }) => isUnread(result));

const sourceIssue = (denied: Gate | undefined, missed: boolean) =>
  denied?.reason ?? (missed ? "Retry or choose another source." : null);

const sourceFailures = (
  reads: WizardReads,
  listsBuilds: boolean,
  drafted: Problem | null,
): ReadonlyArray<FailedSource> => [
  ...failed("Could not load recipes", reads.recipes),
  ...(listsBuilds
    ? [
        ...failed("Could not load builds", reads.newest),
        ...failed("Could not load builds", reads.usable),
      ].slice(0, 1)
    : []),
  ...(drafted === null ? [] : [{ title: "Could not check the selected build", problem: drafted }]),
];

/** Whether the lists that the drafted source comes from failed to load. */
const missedSource = ({ source }: ServerDraft, reads: WizardReads) => {
  if (source === "recipe")
    return retainedQueryValue(reads.recipes) === null && AsyncResult.isFailure(reads.recipes);
  return (
    source === "build" &&
    (failed("", reads.newest).length > 0 || failed("", reads.usable).length > 0)
  );
};

const placeOf = (
  { draft, step: wanted }: WizardState,
  own: ReturnType<typeof serverSteps>,
  reachable: number,
): ServerStep => {
  const start = draft.source === "build" || draft.source === "recipe" ? 1 : 0;
  const chosen = own.findIndex(({ id }) => id === wanted);
  return own[Math.min(chosen === -1 ? start : chosen, reachable)]?.id ?? "source";
};

const draftRecipeOf = (
  { recipeRevisionId }: ServerDraft,
  recipes: ReadonlyArray<Catalog.Recipe> | null,
) => {
  const recipe = recipes?.find(({ latestRevision }) => latestRevision.id === recipeRevisionId);
  return { recipe, facts: recipe === undefined ? null : revisionFacts(recipe.latestRevision) };
};

const refusalOf = (step: ServerStep, server: ReturnType<typeof serverCreateOf>) =>
  step === "review" && Result.isFailure(server) ? server.failure : null;

const submitGate = (create: Gate, secrets: Gate | null) =>
  secrets === null ? create : bothOf(create, secrets);

const isLoading = (
  denied: Gate | undefined,
  build: boolean,
  { source }: ServerDraft,
  reads: WizardReads,
) => {
  if (denied !== undefined) return denied.state === "checking";
  return build || (source === "recipe" && isUnread(reads.recipes));
};

export const wizardOf = (
  props: { readonly projectId: Ids.ProjectId },
  state: WizardState,
  reads: WizardReads,
) => {
  const { draft } = state;
  const checks = projectChecks(props.projectId);
  const gate = (check: Access.Check) => gateOf(reads.access, check);
  const custom = gate(checks.custom);
  const listBuilds = gate(checks.listBuilds);
  const createBuild = gate(checks.createBuild);
  const secrets = gate(checks.secrets);
  const recipes = retainedQueryValue(reads.recipes)?.recipes ?? null;
  const { recipe, facts } = draftRecipeOf(draft, recipes);
  const builds = listBuilds.allowed ? buildsOf(reads) : [];
  const drafted = draftBuildOf(props.projectId, draft, reads, builds);
  const context: ServerContext = {
    room: roomOf(reads),
    recipesOnly: !custom.allowed && custom.state !== "checking",
    offeredRevisions: recipes?.map(({ latestRevision }) => latestRevision.id) ?? null,
    facts,
    buildAvailable: drafted.available,
  };

  const git = state.git && custom.allowed && createBuild.allowed;
  const decided = state.picked || isModified(draft);
  const fromBuild = draft.source === "build";
  const denied = fromBuild ? [custom, listBuilds].find(({ allowed }) => !allowed) : undefined;
  const issue = sourceIssue(denied, drafted.problem !== null || missedSource(draft, reads));

  const own = serverSteps(draft);
  const reachable = git ? 1 : issue === null && decided ? reachableStep(draft, context) : 0;
  const step = placeOf(state, own, reachable);
  const stage: WizardStage = git ? "git" : step;

  const extra = git || (fromBuild && draft.buildId === state.started && createBuild.allowed);
  const [source, ...rest] = own;
  const steps = extra ? [source, GIT, ...rest] : own;

  const server = serverCreateOf(draft, context);
  const unmet = issue ?? stepProblem(step, draft, context) ?? refusalOf(step, server);

  return {
    context,
    custom,
    listBuilds,
    createBuild,
    secrets,
    createVolume: gate(checks.createVolume),
    submit: submitGate(gate(checks.create), sendsSecrets(draft, facts) ? secrets : null),
    recipes,
    recipe,
    facts,
    builds,
    build: drafted.build,
    decided,
    loading: isLoading(denied, drafted.loading, draft, reads),
    git,
    step,
    stage,
    steps,
    current: steps.findIndex(({ id }) => id === stage),
    reachable: extra && !git && reachable > 0 ? reachable + 1 : reachable,
    blocker: step === "source" && !decided ? null : unmet,
    server: Result.getOrNull(server),
    failures: sourceFailures(reads, listBuilds.allowed, drafted.problem),
  };
};

export type Wizard = ReturnType<typeof wizardOf>;

/** What the server is made from, said beside the title. */
export const sourceLine = (draft: ServerDraft, wizard: Wizard) => {
  if (wizard.git) return "Git repository";
  if (wizard.step === "source") {
    return wizard.custom.state === "denied" ? "From a recipe" : null;
  }
  switch (draft.source) {
    case "recipe":
      return wizard.recipe?.name ?? "Recipe";
    case "preset":
      return presetOf(draft.presetId)?.title ?? "Preset";
    case "image":
      return "Custom image";
    case "build":
      return wizard.build === null ? "Git build" : sourceName(wizard.build.repository);
  }
};

export const serverGroups = (draft: ServerDraft, reads: WizardReads) =>
  pickGroups({
    projects: (retainedQueryValue(reads.projects)?.projects ?? []).map((project) => ({
      project,
      units: unitsIn(reads, project.id),
    })),
    shared: sharedServers(retainedQueryValue(reads.shares)?.incoming ?? []),
    keep: draft.startsAfter,
  });

const unitsIn = ({ units }: WizardReads, projectId: Ids.ProjectId): ReadonlyArray<Catalog.Unit> => {
  const read = units.find(({ args }) => args.params.projectId === projectId);
  return read === undefined ? [] : (retainedQueryValue(read.result)?.units ?? []);
};

export const reviewNames = (
  draft: ServerDraft,
  wizard: Wizard,
  reads: WizardReads,
): ReadonlyMap<string, string> =>
  new Map<string, string>([
    ...(retainedQueryValue(reads.volumes)?.volumes ?? []).map(
      ({ id, name }) => [id, name] as const,
    ),
    ...wizard.builds.map((build) => [build.id, buildLabel(build)] as const),
    ...serverGroups(draft, reads).flatMap(({ project, servers }) =>
      servers.map((server) => {
        const place = project?.name ?? server.from;
        return [server.id, place === null ? server.name : `${place} / ${server.name}`] as const;
      }),
    ),
  ]);

export const isGone = (problem: Problem | null) => problem !== null && WITHHELD.has(problem.status);
