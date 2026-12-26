import { Builds, Catalog, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { AccountOrgNodeClient } from "../account/shared/accountOrgNodeApi.ts";
import { ListProjects, ListRecipes, ListUnits } from "../api/queries.ts";
import { expecting, Receipts } from "../api/Receipts.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import {
  CheckAccess,
  GetOrganisation,
  GetOrganisationUsage,
  GetProject,
  ListPorts,
  ListShares,
  ListVolumes,
} from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths, ServerOrigin } from "../navigation/routes.ts";
import { operationsLayer } from "../operations/operationsApi.ts";
import { AddPortsDialog } from "../org/AddPortsDialog.ts";
import { AddPortRange } from "../org/orgCommands.ts";
import { revisionFacts } from "../recipes/recipeFacts.ts";
import { accentOf } from "../ui/accent.ts";
import { Button, ROUND } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Card } from "../ui/Card.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Glide } from "../ui/Glide.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { Page } from "../ui/Page.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { Viewport } from "../ui/Viewport.ts";
import { generatedSecretCount, PRESET_SECRET_LENGTH } from "./appPresets.ts";
import {
  draftOwner,
  EMPTY_SERVER,
  isModified,
  presetOf,
  ServerDraft,
  ServerDraftPatch,
  ServerStep,
  withBuild,
  withImage,
  withPreset,
  withRecipe,
} from "./createServerDraft.ts";
import { GitBuildStep } from "./GitBuildStep.ts";
import { KeepServerDraft, ReadServerDraft } from "./keptServerDraft.ts";
import { CreateServer, GenerateSecrets, GetBuild, ListBuilds } from "./projectsRecipesApi.ts";
import { ServerBasicsStep } from "./serverBasicsStep.ts";
import { type PortAccess, ServerNetworkStep } from "./serverNetworkStep.ts";
import { ServerResourcesStep } from "./serverResourcesStep.ts";
import { ServerReviewStep } from "./serverReviewStep.ts";
import { focusAfterRemoval } from "./serverRows.ts";
import { ServerSetupDialog } from "./ServerSetupDialog.ts";
import { ServerSourceStep } from "./serverSourceStep.ts";
import {
  isGone,
  orgChecks,
  portsSettled,
  projectChecks,
  reviewNames,
  serverGroups,
  sourceLine,
  type Wizard,
  wizardOf,
  type WizardReads,
  WizardStage,
} from "./serverWizard.ts";
import { WizardHeading, WizardHeadingRef, WizardSteps } from "./WizardSteps.ts";

const withoutRow = <R extends { readonly id: number }>(rows: ReadonlyArray<R>, id: number) =>
  rows.filter((row) => row.id !== id);

const RowListName = Schema.Literals(["mounts", "ports", "variables"]);

export const CreateServerMessage = UiSchema.TaggedEnum({
  Restored: { draft: Schema.NullOr(ServerDraft) },
  ReachedOrigin: { draft: ServerDraft },
  UpdatedSearch: { search: Schema.String },
  PickedRecipe: { recipeId: Ids.RecipeId },
  PickedPreset: { presetId: Schema.String },
  GeneratedSecrets: {
    presetId: Schema.String,
    secrets: Schema.Array(Schema.Redacted(Schema.String)),
  },
  PickedImage: {},
  PickedBuild: { build: Schema.toType(Builds.Build) },
  ClickedGit: {},
  StartedBuild: { buildId: Schema.NullOr(Ids.BuildId) },
  ClickedOlder: {},
  ClickedExpand: {},
  ClickedRetry: {},
  Edited: { patch: ServerDraftPatch },
  RemovedRow: { list: RowListName, id: Schema.Finite },
  ClickedGenerate: { id: Schema.Finite },
  GeneratedValue: { id: Schema.Finite, value: Schema.Redacted(Schema.String) },
  ToggledAdvanced: { open: Schema.Boolean },
  ToggledWaitFor: { open: Schema.Boolean },
  ToggledAddRange: { open: Schema.Boolean },
  ClickedCustomize: {},
  ClickedStage: { stage: WizardStage },
  ClickedNext: {},
  ClickedBack: {},
  ClickedCreate: {},
  Succeeded: { change: Schema.toType(Catalog.UnitChange) },
  Failed: { problem: Problem },
  OpenedServer: {},
  ReturnedToForm: {},
  ToggledReset: { open: Schema.Boolean },
  ConfirmedReset: {},
  ClickedOtherSource: {},
});
const Message = CreateServerMessage;

const Model = Schema.Struct({
  restored: Schema.Boolean,
  draft: ServerDraft,
  step: Schema.NullOr(ServerStep),
  picked: Schema.Boolean,
  git: Schema.Boolean,
  gitOpened: Schema.Boolean,
  started: Schema.NullOr(Ids.BuildId),
  /** Counts resets, so that the Git form starts over with each. */
  round: Schema.Finite,
  search: Schema.String,
  expanded: Schema.Boolean,
  advanced: Schema.Boolean,
  waitFor: Schema.Boolean,
  addingRange: Schema.Boolean,
  resetting: Schema.Boolean,
  pending: Schema.Boolean,
  problem: Schema.NullOr(Problem),
  setup: Schema.NullOr(
    Schema.Struct({ unitId: Ids.UnitId, operationId: Ids.OperationId, name: Schema.String }),
  ),
});

const ArrivalMessage = UiSchema.TaggedEnum({});

/** Reports once, when what a link asks for can be filled in. */
const Arrival = Html.component({
  name: "ServerOriginArrival",
  props: Schema.Struct({ draft: ServerDraft }),
  model: Schema.Struct({}),
  message: ArrivalMessage,
  events: UiSchema.TaggedEnum({ Arrived: { draft: ServerDraft } }),
}).make({
  init: ($) => $.set({}).emit({ _tag: "Arrived", draft: $.props.draft }),
  update: {},
  view: (h) => h.span.attr("hidden", ""),
});

type Model = typeof Model.Type;
type H = Html.H<typeof Message.Type>;
type Origin = typeof ServerOrigin.Type;

interface Linked {
  /** What the link fills in, once everything it needs has loaded. */
  readonly arrived: ServerDraft | null;
  readonly missing: boolean;
  readonly problem: Problem | null;
}

const NO_LINK: Linked = { arrived: null, missing: false, problem: null };

const linkedRecipe = (recipeId: Ids.RecipeId, wizard: Wizard, reads: WizardReads): Linked => {
  const recipe = wizard.recipes?.find(({ id }) => id === recipeId);
  const facts = recipe === undefined ? null : revisionFacts(recipe.latestRevision);
  const problem = AsyncResult.isFailure(reads.recipes) ? problemOf(reads.recipes.cause) : null;
  if (recipe === undefined || facts === null)
    return { arrived: null, missing: wizard.recipes !== null || problem !== null, problem };
  return {
    arrived: portsSettled(reads)
      ? withRecipe(EMPTY_SERVER, recipe, facts, wizard.context.room)
      : null,
    missing: false,
    problem,
  };
};

const linkedBuild = (projectId: Ids.ProjectId, wizard: Wizard, reads: WizardReads): Linked => {
  const build = retainedQueryValue(reads.build)?.build;
  const problem = AsyncResult.isFailure(reads.build) ? problemOf(reads.build.cause) : null;
  const elsewhere = build !== undefined && build.projectId !== projectId;
  return {
    arrived: build === undefined || elsewhere ? null : withBuild(EMPTY_SERVER, build),
    missing: wizard.listBuilds.state === "denied" || problem !== null || elsewhere,
    problem,
  };
};

const linkedBy = (
  origin: Origin,
  projectId: Ids.ProjectId,
  wizard: Wizard,
  reads: WizardReads,
): Linked => {
  switch (origin._tag) {
    case "Recipe":
      return linkedRecipe(origin.recipeId, wizard, reads);
    case "Build":
      return linkedBuild(projectId, wizard, reads);
    case "Blank":
      return NO_LINK;
  }
};

const MissingSource = (h: H, origin: Origin, problem: Problem | null) => {
  const recipe = origin._tag === "Recipe";
  return h.div
    .key("missing")
    .class("flex flex-col items-start gap-3")
    .children(
      problem !== null && !isGone(problem)
        ? h.div.class("self-stretch").children(
            ProblemBanner(h, {
              title: recipe ? "Could not load recipes" : "Could not check the selected build",
              error: problem,
              retry: { onPress: Message.ClickedRetry(), pending: false },
            }),
          )
        : h.p
            .class("text-sm")
            .children(
              recipe
                ? "This recipe is no longer available."
                : "This build is unavailable. Choose another source.",
            ),
      Button(h, {
        onPress: Message.ClickedOtherSource(),
        children: ["Choose another source"],
      }),
    );
};

const Waiting = (h: H, project: WizardReads["project"], origin: Origin, linked: Linked) => {
  if (AsyncResult.isFailure(project) && retainedQueryValue(project) === null) {
    const problem = problemOf(project.cause);
    return isGone(problem)
      ? EmptyState(h, {
          icon: "folder",
          title: "This project does not exist",
          className: "py-24",
        })
      : ProblemBanner(h, {
          title: "Could not load this project",
          error: problem,
          retry: { onPress: Message.ClickedRetry(), pending: project.waiting },
        });
  }
  if (linked.missing) return MissingSource(h, origin, linked.problem);
  return h.span
    .key("loading")
    .class("flex items-center gap-2 text-sm text-muted-foreground")
    .attr("role", "status")
    .children(Spinner(h), "Loading source…");
};

/** What the steps share once the project is known. */
interface Stage {
  readonly model: Model;
  readonly wizard: Wizard;
  readonly reads: WizardReads;
  readonly orgId: Ids.OrgId;
}

const portAccess = ({ wizard, reads, orgId }: Stage): PortAccess<typeof Message.Type> => ({
  room: wizard.context.room,
  addRange: gateOf(reads.orgAccess, orgChecks(orgId).addRange),
  onAddRange: Message.ToggledAddRange({ open: true }),
});

const usageIn = (reads: WizardReads) => retainedQueryValue(reads.usage)?.usage ?? null;

const onEdit = (patch: Partial<ServerDraft>) => Message.Edited({ patch });

const olderBuilds = (reads: WizardReads) => {
  const more = retainedQueryValue(reads.usable)?.more;
  return {
    more: more !== undefined && more._tag !== "End",
    loading: more?._tag === "Loading",
    problem: more?._tag === "Failed" ? more.error : null,
  };
};

const SourceStage = (h: H, { model, wizard, reads, orgId }: Stage) =>
  ServerSourceStep(h, {
    draft: model.draft,
    orgId,
    decided: wizard.decided,
    search: model.search,
    expanded: model.expanded,
    recipes: wizard.recipes,
    builds: wizard.builds,
    older: olderBuilds(reads),
    loading:
      reads.recipes._tag === "Initial" ||
      (wizard.listBuilds.allowed && reads.newest._tag === "Initial"),
    failures: wizard.failures,
    retrying: reads.recipes.waiting || reads.build.waiting,
    portsReady: portsSettled(reads),
    recipesOnly: retainedQueryValue(reads.org)?.organisation.recipePolicy.recipesOnly ?? false,
    mayChooseRecipes: gateOf(reads.orgAccess, orgChecks(orgId).recipes).allowed,
    custom: wizard.custom,
    createBuild: wizard.createBuild,
    on: {
      search: (search) => Message.UpdatedSearch({ search }),
      recipe: (recipeId) => Message.PickedRecipe({ recipeId }),
      preset: (presetId) => Message.PickedPreset({ presetId }),
      build: (build) => Message.PickedBuild({ build }),
      image: Message.PickedImage(),
      git: Message.ClickedGit(),
      older: Message.ClickedOlder(),
      expand: Message.ClickedExpand(),
      retry: Message.ClickedRetry(),
    },
  });

const StageBody = (h: H, stage: Stage) => {
  const { model, wizard, reads } = stage;
  const { draft, pending } = model;
  switch (wizard.step) {
    case "source":
      return SourceStage(h, stage);
    case "basics":
      return ServerBasicsStep(h, {
        draft,
        facts: wizard.facts,
        build: wizard.build,
        usage: usageIn(reads),
        disabled: pending,
        advanced: model.advanced,
        maySetSecrets: wizard.secrets.allowed,
        onEdit,
        onAdvanced: (open) => Message.ToggledAdvanced({ open }),
        onCustomize: Message.ClickedCustomize(),
      });
    case "resources":
      return ServerResourcesStep(h, {
        draft,
        owner: draftOwner(draft, wizard.facts),
        volumes: retainedQueryValue(reads.volumes)?.volumes ?? [],
        volumesProblem:
          AsyncResult.isFailure(reads.volumes) && retainedQueryValue(reads.volumes) === null
            ? problemOf(reads.volumes.cause)
            : null,
        usage: usageIn(reads),
        createVolume: wizard.createVolume,
        disabled: pending,
        onEdit,
        onRemove: (id) => Message.RemovedRow({ list: "mounts", id }),
        onRetry: Message.ClickedRetry(),
      });
    case "network":
      return ServerNetworkStep(h, {
        draft,
        facts: wizard.facts,
        ports: portAccess(stage),
        disabled: pending,
        maySetSecrets: wizard.secrets.allowed,
        waitFor: {
          open: model.waitFor,
          groups: serverGroups(draft, reads),
          loading: reads.projects._tag === "Initial",
          failed: reads.units.some(({ result }) => AsyncResult.isFailure(result)),
          onToggle: (open) => Message.ToggledWaitFor({ open }),
        },
        onEdit,
        onRemove: (list, id) => Message.RemovedRow({ list, id }),
        onGenerate: (id) => Message.ClickedGenerate({ id }),
      });
    case "review":
      return h.div.class("flex flex-col gap-4").children(
        ServerReviewStep(h, {
          draft,
          recipe: wizard.recipe,
          facts: wizard.facts,
          build: wizard.build,
          names: reviewNames(draft, wizard, reads),
          usage: usageIn(reads),
          ports: portAccess(stage),
          server: wizard.server === null ? null : Redacted.value(wizard.server),
          onEdit,
          onCustomize: Message.ClickedCustomize(),
        }),
        model.problem === null
          ? null
          : h.div.key("problem").children(
              ProblemBanner(h, {
                title: "Could not create the server",
                error: model.problem,
                raised: true,
              }),
            ),
      );
  }
};

const Forward = (h: H, last: boolean, pending: boolean, blocked: boolean) => {
  const button = Button(h, {
    variant: last ? "brand" : "default",
    className: "ml-auto phone:flex-1",
    disabled: blocked,
    loading: last && pending,
    children: last
      ? [pending ? null : Icon(h, "check"), "Create server"]
      : ["Next", Icon(h, "chevronRight")],
  }).key("forward");
  if (!last) return button.on("click", Message.ClickedNext());
  return pending
    ? button
    : button.on("click", ({ clickCount }) =>
        clickCount > 1 ? undefined : Message.ClickedCreate(),
      );
};

const Footer = (h: H, { step, blocker, submit }: Wizard, pending: boolean) => {
  const last = step === "review";
  const refusal = blocker ?? (last && !submit.allowed ? submit.reason : null);
  const first = step === "source";
  if (first && refusal === null) return null;
  return h.div
    .key("footer")
    .class("wizard-footer")
    .children(
      first
        ? null
        : Button(h, {
            variant: "ghost",
            className: "-ml-2",
            disabled: pending,
            onPress: Message.ClickedBack(),
            children: [Icon(h, "chevronLeft"), "Back"],
          }).key("back"),
      refusal === null
        ? null
        : h.span
            .key("blocker")
            .class(
              "flex min-w-0 flex-1 items-start gap-1.5 text-xs wrap-anywhere text-warning-foreground @max-md/wizard:order-first @max-md/wizard:basis-full",
            )
            .attr("role", "status")
            .children(Icon(h, "alert", "size-4 shrink-0"), refusal),
      first ? null : Forward(h, last, pending, refusal !== null),
    );
};

const ResetForm = (h: H, phone: boolean) =>
  Button(h, {
    size: "sm",
    variant: "ghost",
    className: phone ? ROUND : "text-muted-foreground",
    label: "Reset form",
    onPress: Message.ToggledReset({ open: true }),
    children: [Icon(h, "restart"), phone ? null : "Reset"],
  }).key("reset");

const Dialogs = (h: H, { setup, addingRange, resetting }: Model, orgId: Ids.OrgId) => [
  addingRange
    ? AddPortsDialog(h, {
        key: "add-range",
        props: { orgId },
        onEmit: { Closed: () => Message.ToggledAddRange({ open: false }) },
      })
    : null,
  setup === null
    ? null
    : ServerSetupDialog(h, {
        key: `setup-${setup.operationId}`,
        props: setup,
        onEmit: {
          Opened: () => Message.OpenedServer(),
          WentBack: () => Message.ReturnedToForm(),
        },
      }),
  ConfirmDialog(h, {
    key: "confirm-reset",
    props: {
      open: resetting,
      title: "Reset this form?",
      description: "This discards the settings you entered for this server.",
      confirmLabel: "Reset form",
      cancelLabel: "Keep editing",
      pending: false,
      problem: null,
    },
    onEmit: {
      Confirmed: () => Message.ConfirmedReset(),
      Closed: () => Message.ToggledReset({ open: false }),
    },
  }),
];

const GitForm = (h: H, { model, wizard, orgId }: Stage, projectId: Ids.ProjectId) =>
  h.div
    .key("git")
    .class("flex min-w-0 flex-1 flex-col")
    .attr("hidden", wizard.git ? undefined : "")
    .children(
      GitBuildStep(h, {
        key: `git-${model.round}`,
        props: { projectId, orgId, recent: wizard.builds },
        onEmit: {
          Started: ({ buildId }) => Message.StartedBuild({ buildId }),
          Picked: ({ build }) => Message.PickedBuild({ build }),
          Left: () => Message.ClickedStage({ stage: "source" }),
        },
      }),
    );

const WizardCard = (h: H, stage: Stage, projectId: Ids.ProjectId, phone: boolean) => {
  const { model, wizard } = stage;
  const { pending } = model;
  const title = wizard.steps[wizard.current]?.title ?? "Source";
  return Card(h, "@container/wizard relative phone:grow")
    .key("wizard")
    .attr("data-dockless", "")
    .children(
      WizardSteps(h, {
        phone,
        steps: wizard.steps,
        current: wizard.current,
        reachable: pending ? -1 : wizard.reachable,
        onPick: (next) => Message.ClickedStage({ stage: next }),
      }),
      h.div
        .key("stage")
        .class("flex min-w-0 flex-1 flex-col")
        .children(
          WizardHeading(h, {
            key: "heading",
            props: {
              // Customizing may stay on the step, for what is missing there, without its button.
              stage: `${wizard.stage} ${model.draft.customize}`,
              title: wizard.git ? "Git repository" : title,
              ahead: model.picked && wizard.current > 0,
            },
          }),
          Glide(h, {
            key: "body",
            className: "flex flex-col phone:grow",
            content: h.div.class("flex min-w-0 flex-col phone:grow"),
            children: [
              model.gitOpened ? GitForm(h, stage, projectId) : null,
              wizard.git
                ? null
                : h.div
                    .key(`body-${wizard.step}`)
                    .class("wizard-fields")
                    .children(StageBody(h, stage)),
              wizard.git ? null : Footer(h, wizard, pending),
            ],
          }),
        ),
    );
};

const headerOf = (h: H, project: Catalog.Project | null, projectId: Ids.ProjectId) => {
  const to = paths.project(projectId, "servers", project?.organisationId ?? null);
  const label = project?.name ?? "Project";
  return {
    title: "New server",
    up: { to, label },
    eyebrow: [Link(h, to).class("rounded-sm focus-ring hover:text-foreground").children(label)],
    ...(project === null ? {} : { artwork: { id: project.id, accent: accentOf(project) } }),
  };
};

export const CreateServerScreenNoDeps = Html.component({
  name: "CreateServerScreen",
  props: Schema.Struct({ projectId: Ids.ProjectId, origin: ServerOrigin }),
  model: Model,
  message: Message,
  reads: { viewport: Viewport },
  queries: {
    project: {
      query: GetProject,
      args: ({ props }) => ({ params: { projectId: props.projectId } }),
    },
    org: {
      query: GetOrganisation,
      args: ({ queries }) => {
        const orgId = retainedQueryValue(queries.project)?.project.organisationId;
        return orgId === undefined ? undefined : { params: { orgId } };
      },
    },
    recipes: {
      query: ListRecipes,
      args: ({ queries }) => {
        const organisationId = retainedQueryValue(queries.project)?.project.organisationId;
        return organisationId === undefined ? undefined : { query: { organisationId } };
      },
    },
    usage: {
      query: GetOrganisationUsage,
      args: ({ queries }) => {
        const orgId = retainedQueryValue(queries.project)?.project.organisationId;
        return orgId === undefined ? undefined : { params: { orgId } };
      },
    },
    volumes: {
      query: ListVolumes,
      args: ({ props }) => ({ params: { projectId: props.projectId } }),
    },
    projects: {
      query: ListProjects,
      args: ({ queries }) => {
        const orgId = retainedQueryValue(queries.project)?.project.organisationId;
        return orgId === undefined ? undefined : { params: { orgId } };
      },
    },
    units: {
      queryMany: ListUnits,
      args: ({ queries }) =>
        retainedQueryValue(queries.projects)?.projects.map(({ id }) => ({
          params: { projectId: id },
        })) ?? [],
    },
    ports: {
      queryMany: ListPorts,
      args: ({ queries }) =>
        queries.units.flatMap(
          ({ result }) =>
            retainedQueryValue(result)?.units.map(({ id }) => ({ params: { unitId: id } })) ?? [],
        ),
    },
    access: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: Object.values(projectChecks(props.projectId)) }),
    },
    orgAccess: {
      query: CheckAccess,
      args: ({ queries }) => {
        const orgId = retainedQueryValue(queries.project)?.project.organisationId;
        return orgId === undefined ? undefined : { checks: Object.values(orgChecks(orgId)) };
      },
    },
    shares: {
      query: ListShares,
      args: ({ queries }) => {
        const orgId = retainedQueryValue(queries.project)?.project.organisationId;
        return orgId !== undefined && gateOf(queries.orgAccess, orgChecks(orgId).shares).allowed
          ? { params: { orgId } }
          : undefined;
      },
    },
    newest: {
      query: ListBuilds,
      args: ({ props, queries }) =>
        gateOf(queries.access, projectChecks(props.projectId).listBuilds).allowed
          ? { projectId: props.projectId, deployable: false }
          : undefined,
    },
    usable: {
      query: ListBuilds,
      args: ({ props, queries }) =>
        gateOf(queries.access, projectChecks(props.projectId).listBuilds).allowed
          ? { projectId: props.projectId, deployable: true }
          : undefined,
    },
    build: {
      query: GetBuild,
      args: ({ model, props, queries }) => {
        const buildId =
          props.origin._tag === "Build"
            ? props.origin.buildId
            : model.draft.source === "build"
              ? model.draft.buildId
              : null;
        return buildId !== null &&
          gateOf(queries.access, projectChecks(props.projectId).listBuilds).allowed
          ? { params: { buildId } }
          : undefined;
      },
      dropPrevious: true,
    },
  },
}).make({
  init: ($) =>
    $.set({
      restored: false,
      draft: EMPTY_SERVER,
      step: null,
      picked: false,
      git: false,
      gitOpened: false,
      started: null,
      round: 0,
      search: "",
      expanded: false,
      advanced: false,
      waitFor: false,
      addingRange: false,
      resetting: false,
      pending: false,
      problem: null,
      setup: null,
    }).run(
      ReadServerDraft.make({ projectId: $.props.projectId }).pipe(
        Command.map((draft) => Message.Restored({ draft })),
      ),
    ),
  update: ($, message) => {
    const { projectId } = $.props;
    const { draft, pending } = $.model;
    const keep = (next: ServerDraft | null) =>
      KeepServerDraft.make({ projectId, draft: next }).pipe(Command.asNoop);
    const edit = (patch: Partial<ServerDraft>) => {
      const next = { ...draft, ...patch };
      return $.evolve({ draft: next, problem: null }).run(keep(next));
    };
    const pick = (next: ServerDraft) =>
      $.evolve({
        draft: next,
        step: "basics",
        picked: true,
        git: false,
        search: "",
        problem: null,
      }).run(keep(next));
    const open = (stage: WizardStage) =>
      stage === "git"
        ? $.evolve({ git: true, gitOpened: true, search: "" })
        : $.evolve({ git: false, step: stage, search: "", problem: null });
    const wizard = () => wizardOf($.props, $.model, $.queries);
    const toServer = (unitId: Ids.UnitId) =>
      OpenPath.make({ to: paths.server(unitId) }).pipe(Command.asNoop);
    const blank = OpenPath.make({ to: paths.newServer(projectId), replace: true }).pipe(
      Command.asNoop,
    );

    return Message.match(message, {
      Restored: ({ draft: kept }) => $.evolve({ restored: true, draft: kept ?? EMPTY_SERVER }),
      ReachedOrigin: ({ draft: next }) => pick(next).run(blank),
      UpdatedSearch: ({ search }) => $.evolve({ search }),
      PickedRecipe: ({ recipeId }) => {
        const { recipes, context } = wizard();
        const recipe = recipes?.find(({ id }) => id === recipeId);
        const facts = recipe === undefined ? null : revisionFacts(recipe.latestRevision);
        return recipe === undefined || facts === null
          ? $.model
          : pick(withRecipe(draft, recipe, facts, context.room));
      },
      PickedPreset: ({ presetId }) => {
        const preset = presetOf(presetId);
        if (preset === undefined) return $.model;
        if (draft.source === "preset" && draft.presetId === presetId) return pick(draft);
        return $.run(
          GenerateSecrets.make({
            count: generatedSecretCount(preset),
            length: PRESET_SECRET_LENGTH,
          }).pipe(Command.map((secrets) => Message.GeneratedSecrets({ presetId, secrets }))),
        );
      },
      GeneratedSecrets: ({ presetId, secrets }) => {
        const preset = presetOf(presetId);
        return preset === undefined ? $.model : pick(withPreset(draft, preset, secrets));
      },
      PickedImage: () => pick(withImage(draft)),
      PickedBuild: ({ build }) => pick(withBuild(draft, build)),
      ClickedGit: () => open("git"),
      StartedBuild: ({ buildId }) => $.evolve({ started: buildId }),
      ClickedOlder: () => $.loadMore("usable"),
      ClickedExpand: () => $.evolve({ expanded: true }),
      ClickedRetry: () => $.run(RetryReads.make().pipe(Command.asNoop)),
      Edited: ({ patch }) => (pending ? $.model : edit(patch)),
      RemovedRow: ({ list, id }) => {
        if (pending) return $.model;
        const target = focusAfterRemoval(list, draft[list], id);
        const patch =
          list === "mounts"
            ? { mounts: withoutRow(draft.mounts, id) }
            : list === "ports"
              ? { ports: withoutRow(draft.ports, id) }
              : { variables: withoutRow(draft.variables, id) };
        return edit(patch).run(
          HtmlCommand.Focus.make({ ref: target, options: { preventScroll: true } }).pipe(
            Command.asNoop,
          ),
        );
      },
      ClickedGenerate: ({ id }) =>
        $.run(
          GenerateSecrets.make({ count: 1, length: PRESET_SECRET_LENGTH }).pipe(
            Command.map(([value = Redacted.make("")]) => Message.GeneratedValue({ id, value })),
          ),
        ),
      GeneratedValue: ({ id, value }) =>
        edit({
          variables: draft.variables.map((row) => (row.id === id ? { ...row, value } : row)),
        }),
      ToggledAdvanced: ({ open: advanced }) => $.evolve({ advanced }),
      ToggledWaitFor: ({ open: waitFor }) => $.evolve({ waitFor }),
      ToggledAddRange: ({ open: addingRange }) => $.evolve({ addingRange }),
      ClickedCustomize: () => edit({ customize: true }).evolve({ step: "resources" }),
      ClickedStage: ({ stage }) => (pending ? $.model : open(stage)),
      ClickedNext: () => {
        const { blocker, steps, current } = wizard();
        const next = steps[current + 1];
        return blocker !== null || next === undefined ? $.model : open(next.id);
      },
      ClickedBack: () => {
        const { steps, current } = wizard();
        const previous = steps[current - 1];
        return pending || previous === undefined ? $.model : open(previous.id);
      },
      ClickedCreate: () => {
        const { blocker, submit, server } = wizard();
        if (pending || blocker !== null || !submit.allowed || server === null) return $.model;
        return $.evolve({ pending: true, problem: null }).run(
          CreateServer.make({ projectId, name: Redacted.value(server).name, server }).pipe(
            Command.match({
              onSuccess: (change) => Message.Succeeded({ change }),
              onFailure: (problem) => Message.Failed({ problem }),
            }),
          ),
        );
      },
      Succeeded: ({ change: { unit, operationId } }) => {
        const cleared = $.evolve({
          pending: false,
          setup: operationId === null ? null : { unitId: unit.id, operationId, name: unit.name },
        }).run(keep(null));
        return operationId === null ? cleared.run(toServer(unit.id)) : cleared;
      },
      Failed: ({ problem }) => $.evolve({ pending: false, problem }),
      OpenedServer: () =>
        $.model.setup === null ? $.model : $.run(toServer($.model.setup.unitId)),
      ReturnedToForm: () => $.evolve({ setup: null }).run(keep(draft)),
      ToggledReset: ({ open: resetting }) => $.evolve({ resetting }),
      ConfirmedReset: () =>
        $.evolve({
          draft: EMPTY_SERVER,
          step: "source",
          picked: false,
          git: false,
          gitOpened: false,
          started: null,
          round: (count) => count + 1,
          search: "",
          expanded: false,
          advanced: false,
          resetting: false,
          problem: null,
        })
          .run(keep(null))
          .run(
            HtmlCommand.Focus.make({
              ref: WizardHeadingRef,
              options: { preventScroll: true },
            }).pipe(Command.asNoop),
          ),
      ClickedOtherSource: () => $.evolve({ step: "source" }).run(blank),
    });
  },
  subscriptions: ({ model }) => expecting([model.pending], () => model.pending),
  view: (h, model) => {
    const { projectId, origin } = h.props;
    const { queries } = h;
    const { draft, pending } = model;
    const phone = h.reads.viewport.shell === "phone";
    const project = retainedQueryValue(queries.project)?.project ?? null;
    const orgId = project?.organisationId ?? null;
    const wizard = wizardOf(h.props, model, queries);
    const { step } = wizard;
    const line = sourceLine(draft, wizard);

    const count = h.span
      .key("count")
      .class("shrink-0 text-xs tabular-nums desk:text-muted-foreground")
      .children(`Step ${wizard.current + 1} of ${wizard.steps.length}`);

    const header = { shell: h.reads.viewport.shell, ...headerOf(h, project, projectId) };
    const place =
      project === null ? null : h.span.key("place").class("truncate").children(project.name);

    const linked = linkedBy(origin, projectId, wizard, queries);

    if (
      !model.restored ||
      project === null ||
      orgId === null ||
      origin._tag !== "Blank" ||
      wizard.loading
    ) {
      return Page(h, {
        ...header,
        phoneMeta: [place],
        children: [
          model.restored && linked.arrived !== null
            ? Arrival(h, {
                key: "arrival",
                props: { draft: linked.arrived },
                onEmit: { Arrived: ({ draft: next }) => Message.ReachedOrigin({ draft: next }) },
              })
            : null,
          Waiting(h, queries.project, origin, linked),
        ],
      });
    }

    const stage: Stage = { model, wizard, reads: queries, orgId };
    const resettable = !wizard.git && isModified(draft) && !pending;
    const quiet = !wizard.git && step === "basics" && draft.source === "build";

    return Page(h, {
      ...header,
      meta: [
        line === null || quiet
          ? null
          : h.span
              .key(line)
              .class(
                "motion-safe:animate-in motion-safe:duration-(--duration-pop) motion-safe:fade-in-0",
              )
              .children(line),
      ],
      phoneMeta: [
        h.span
          .attr("data-facts", "")
          .children(
            place,
            count,
            line === null
              ? null
              : h.span.key("source").class("truncate text-muted-foreground").children(line),
          ),
      ],
      actions: [count, resettable ? ResetForm(h, false) : null],
      phoneActions: [resettable ? ResetForm(h, true) : null],
      children: [WizardCard(h, stage, projectId, phone), ...Dialogs(h, model, orgId)],
    });
  },
});

export const CreateServerScreen = CreateServerScreenNoDeps.pipe(
  Component.provide([
    operationsLayer,
    Receipts.layer,
    ListShares.layerLive,
    AddPortRange.layerLasting.pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ]),
);
