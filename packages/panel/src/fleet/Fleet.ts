import { type Access, type Catalog, Ids } from "@alloco/contract";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListPins } from "../account/shared/accountOrgNodeApi.ts";
import { AlertsBell } from "../alerts/AlertsBell.ts";
import { pinnedFirst } from "../api/pinnedPlaces.ts";
import { ListOrganisations, ListProjects, ListRecipes, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, decisionsOf, GetOrganisation } from "../api/sharedQueries.ts";
import { KeepChoice, ReadChoice } from "../browser/localChoices.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { Asked, ask, ShellDialogs } from "../shell/ShellDialogs.ts";
import { WorkspaceSwitch } from "../shell/WorkspaceSwitch.ts";
import { StatusDot } from "../ui/Badge.ts";
import { Button, buttonLook } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FilterField, FocusOnClick } from "../ui/FilterField.ts";
import { plural } from "../ui/format.ts";
import { GroupHead } from "../ui/Group.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Menu } from "../ui/Menu.ts";
import { Page } from "../ui/Page.ts";
import { iconOf } from "../ui/recipeIcons.ts";
import { ViewPicker } from "../ui/ViewPicker.ts";
import { type ShellKind, Viewport } from "../ui/Viewport.ts";
import { countStates, narrow, STATE_FILTERS, StateFilter, type Summary } from "./fleetView.ts";
import { FleetPlaceholder, IncidentStrip, PhoneCounts, PhoneProjects } from "./PhoneFleet.ts";
import { ProjectCard, ProjectList, type ProjectOptions } from "./ProjectEntry.ts";
import { StateMenu } from "./StateMenu.ts";

const LAYOUT = "alloco_desktop_fleet_view";
const Layout = Schema.Literals(["cards", "list"]);
const isLayout = Schema.is(Layout);

/** How long a phone waits for the last servers before it shows what it has. */
const PATIENCE = Duration.millis(2500);

const FleetMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  PickedState: { state: StateFilter },
  PickedLayout: { layout: Layout },
  ReadLayout: { value: Schema.NullOr(Schema.String) },
  PressedEnter: {},
  ToggledIncidents: { open: Schema.Boolean },
  WaitedEnough: {},
  ClickedClear: {},
  ClickedNewProject: { forServer: Schema.Boolean },
  PickedProject: { projectId: Ids.ProjectId },
  ClickedRetry: {},
});
type FleetMessage = typeof FleetMessage.Type;

const CREATE_PROJECT = 0;
const CHECKS_PER_PROJECT = 2;

const checksOf = (
  org: Ids.OrgId,
  projects: ReadonlyArray<Catalog.Project>,
): ReadonlyArray<Access.Check> => [
  { action: "project.create", targets: { org } },
  ...projects.flatMap(({ id }) => [
    { action: "unit.create", targets: { project: id } } as const,
    { action: "project.update", targets: { project: id } } as const,
  ]),
];

type UnitsRead = AsyncResult.AsyncResult<{ readonly units: ReadonlyArray<Catalog.Unit> }, unknown>;

const summaryOf = (project: Catalog.Project, read: UnitsRead | undefined): Summary => {
  const units = read === undefined ? null : (retainedQueryValue(read)?.units ?? null);
  const failed = read !== undefined && AsyncResult.isFailure(read) && units === null;
  return {
    project,
    units: units ?? [],
    read: failed ? "failed" : units === null ? "loading" : "loaded",
    error: failed ? read.cause : null,
    retrying: read?.waiting === true,
  };
};

const summariesOf = (queries: {
  readonly projects: AsyncResult.AsyncResult<
    { readonly projects: ReadonlyArray<Catalog.Project> },
    unknown
  >;
  readonly units: ReadonlyArray<{
    readonly args: { readonly params: { readonly projectId: Ids.ProjectId } };
    readonly result: UnitsRead;
  }>;
  readonly pins: AsyncResult.AsyncResult<
    { readonly projects: ReadonlyArray<Ids.ProjectId> },
    unknown
  >;
}) => {
  const reads = new Map(queries.units.map(({ args, result }) => [args.params.projectId, result]));
  return pinnedFirst(
    retainedQueryValue(queries.projects)?.projects ?? [],
    retainedQueryValue(queries.pins)?.projects ?? [],
    ({ id }) => id,
  ).map((project) => summaryOf(project, reads.get(project.id)));
};

const NoOrganisation = <M>(h: Html.H<M>) =>
  EmptyState(h, {
    icon: "folder",
    title: "You are not in an organisation yet",
    description: "Ask an organisation owner for an invite link to get started.",
    className: "py-24",
  });

const FleetModel = Schema.Struct({
  search: Schema.String,
  state: StateFilter,
  layout: Layout,
  incidentsOpen: Schema.Boolean,
  waited: Schema.Boolean,
});
type FleetModel = typeof FleetModel.Type;
type H = Html.H<FleetMessage>;

interface Rights {
  readonly canCreateProject: boolean;
  readonly of: (projectId: Ids.ProjectId) => {
    readonly canCreate: boolean;
    readonly canCustomize: boolean;
  };
}

const NO_RIGHTS = { canCreate: false, canCustomize: false };

const rightsIn = (
  decisions: ReturnType<typeof decisionsOf>,
  projects: ReadonlyArray<Catalog.Project>,
): Rights => {
  const allows = (index: number) => decisions?.[index]?.status === "allow";
  const byProject = new Map(
    projects.map(({ id }, index) => {
      const at = CREATE_PROJECT + 1 + index * CHECKS_PER_PROJECT;
      return [id, { canCreate: allows(at), canCustomize: allows(at + 1) }] as const;
    }),
  );
  return {
    canCreateProject: allows(CREATE_PROJECT),
    of: (projectId) => byProject.get(projectId) ?? NO_RIGHTS,
  };
};

const NewProject = (h: H, phone: boolean) =>
  Button(h, {
    size: phone ? "icon" : "default",
    label: "New project",
    onPress: FleetMessage.ClickedNewProject({ forServer: false }),
    children: [Icon(h, "folderPlus"), phone ? null : "New project"],
  });

const NewServer = (
  h: H,
  summaries: ReadonlyArray<Summary>,
  { canCreateProject, of }: Rights,
  phone: boolean,
) => {
  const children = [Icon(h, "plus"), "New server"];
  if (summaries.length === 0)
    return canCreateProject
      ? Button(h, {
          variant: "brand",
          onPress: FleetMessage.ClickedNewProject({ forServer: true }),
          children,
        })
      : null;
  const variant = phone ? "outline" : "default";
  const allowed = summaries.filter(({ project }) => of(project.id).canCreate);
  const [only] = allowed;
  if (only === undefined) return null;
  if (allowed.length === 1)
    return Button(h, {
      variant,
      onPress: FleetMessage.PickedProject({ projectId: only.project.id }),
      children,
    });
  return Menu(h, {
    key: "new-server",
    props: {
      label: "New server",
      look: buttonLook({ variant }),
      attrs: { "data-slot": "button" },
      popup: "min-w-48",
      entries: allowed.map(({ project }, index) => ({
        value: project.id,
        label: project.name,
        icon: "folder" as const,
        ...(index === 0 ? { heading: "Choose a project" } : {}),
      })),
    },
    onEmit: {
      Picked: ({ value }) => FleetMessage.PickedProject({ projectId: Ids.ProjectId.make(value) }),
    },
    slots: { trigger: children, footer: [] },
  });
};

const NoProjects = (h: H, canCreateProject: boolean) =>
  EmptyState(h, {
    icon: "folder",
    title: "No projects yet",
    className: "px-4 py-10",
    action: canCreateProject
      ? [
          Button(h, {
            onPress: FleetMessage.ClickedNewProject({ forServer: false }),
            children: [Icon(h, "plus"), "New project"],
          }),
        ]
      : [],
  });

const NoMatch = (h: H, { search, state }: FleetModel, phone: boolean) => {
  const typed = search.trim();
  const byState = state !== "all";
  const label = phone || (typed !== "" && byState) ? "Clear filters" : "Clear filter";
  const under = byState ? ` under ${STATE_FILTERS[state].label}` : "";
  return EmptyState(h, {
    icon: "search",
    title: typed === "" && byState ? STATE_FILTERS[state].none : "No matching projects or servers",
    className: "py-8",
    ...(typed === "" ? {} : { description: `No projects or servers match “${typed}”${under}.` }),
    action: [
      Button(h, { onPress: FleetMessage.ClickedClear(), children: [label] }).onMount(
        FocusOnClick({ target: phone ? "h2" : "input" }),
      ),
    ],
  });
};

const Toolbar = (h: H, { search, state, layout }: FleetModel, phone: boolean, empty: boolean) => [
  FilterField(h, {
    label: "Filter projects and servers",
    ...(phone ? { placeholder: "Project or server" } : {}),
    value: search,
    onUpdate: (next) => FleetMessage.UpdatedSearch({ search: next }),
    onEnter: FleetMessage.PressedEnter(),
  }),
  empty
    ? null
    : StateMenu(h, { state, onPick: (next) => FleetMessage.PickedState({ state: next }) }),
  empty || phone || state === "all"
    ? null
    : Button(h, {
        variant: "ghost",
        className: "text-muted-foreground",
        onPress: FleetMessage.ClickedClear(),
        children: [Icon(h, "close"), "Clear"],
      }).onMount(FocusOnClick({ target: "input" })),
  empty || phone
    ? null
    : ViewPicker(h, {
        label: "Project view",
        views: Layout.literals,
        value: layout,
        onPick: (next) => FleetMessage.PickedLayout({ layout: next }),
      }),
];

const Entries = (
  h: H,
  entries: ReadonlyArray<ProjectOptions<FleetMessage>>,
  layout: FleetModel["layout"],
) =>
  layout === "list"
    ? ProjectList(h, entries)
    : h.div
        .key("cards")
        .class("grid gap-3 @xl:grid-cols-2 @min-[58rem]:grid-cols-3 @min-[82rem]:grid-cols-4")
        .children(entries.map((entry) => ProjectCard(h, entry)));

const countWords = (label: string, count: number) =>
  `${count} ${label === "Unexpected stop" && count > 1 ? "unexpected stops" : label.toLowerCase()}`;

const ServerCounts = (h: H, summaries: ReadonlyArray<Summary> | null) => {
  if (summaries === null || summaries.some(({ read }) => read === "loading"))
    return ["Loading servers…"];
  const unread = summaries.filter(({ read }) => read === "failed").length;
  const counts = countStates(summaries.flatMap(({ units }) => units));
  if (counts.length === 0 && unread === 0) return ["No servers yet"];
  return [
    unread === 0
      ? null
      : h.span
          .class("text-warning-foreground")
          .children(`${plural(unread, "project")} failed to load`),
    ...counts.map(({ label, tone, count }) =>
      h.span
        .key(label)
        .class("inline-flex items-center gap-1.5")
        .children(StatusDot(h, tone, "size-1.5"), countWords(label, count)),
    ),
  ];
};

const OrganisationsFailed = (
  h: H,
  { cause, waiting }: Pick<AsyncResult.Failure<unknown, unknown>, "cause" | "waiting">,
) =>
  ProblemBanner(h, {
    title: "Could not load your organisations",
    error: cause,
    retry: { onPress: FleetMessage.ClickedRetry(), pending: waiting },
  });

type OrgsRead = AsyncResult.AsyncResult<unknown, unknown>;

const NoOrgFleet = (h: H, shell: ShellKind, orgs: OrgsRead, waiting: boolean) => {
  const phone = shell === "phone";
  const loading = phone ? PhoneCounts(h, null) : ["Loading servers…"];
  const content = () => {
    if (AsyncResult.isFailure(orgs)) return OrganisationsFailed(h, orgs);
    if (!waiting) return NoOrganisation(h);
    return phone ? FleetPlaceholder(h) : null;
  };
  return Page(h, {
    shell,
    title: waiting && phone ? undefined : "Fleet",
    printed: true,
    artwork: undefined,
    meta: waiting ? loading : [],
    children: [content()],
  });
};

interface Section {
  readonly model: FleetModel;
  readonly read: AsyncResult.AsyncResult<
    { readonly projects: ReadonlyArray<Catalog.Project> },
    unknown
  >;
  readonly summaries: ReadonlyArray<Summary>;
  readonly entries: ReadonlyArray<ProjectOptions<FleetMessage>>;
  readonly rights: Rights;
  readonly phone: boolean;
  readonly recipes: ReadonlyArray<Catalog.Recipe>;
}

const Projects = (h: H, { model, read, summaries, entries, rights, phone, recipes }: Section) => {
  const { search, state } = model;
  const listed = retainedQueryValue(read)?.projects ?? null;
  const failed = AsyncResult.isFailure(read);
  const empty = summaries.length === 0;
  const icons = new Map(recipes.map((recipe) => [recipe.id, iconOf(recipe)] as const));
  const projects = () => {
    if (listed === null)
      return failed
        ? null
        : h.div
            .key("loading")
            .class("grid place-items-center py-24")
            .children(Spinner(h, "text-muted-foreground"));
    if (empty) return NoProjects(h, rights.canCreateProject);
    if (entries.length === 0) return NoMatch(h, model, phone);
    if (!phone) return Entries(h, entries, model.layout);
    return PhoneProjects(h, entries, ({ recipeId }) =>
      recipeId === null ? null : (icons.get(recipeId) ?? null),
    );
  };
  return h.section
    .key("projects")
    .class("@container/group flex min-w-0 flex-col gap-3")
    .attr("aria-label", "Projects")
    .children(
      GroupHead(h, {
        id: h.id("projects"),
        icon: "folder",
        title: "Projects",
        focusable: true,
        ...(empty ? {} : { count: { shown: entries.length, total: summaries.length } }),
        ...(empty && phone ? {} : { toolbar: Toolbar(h, model, phone, empty) }),
        actions: [
          rights.canCreateProject ? NewProject(h, phone) : null,
          listed === null ? null : NewServer(h, summaries, rights, phone),
        ],
      }),
      h.span
        .class("sr-only")
        .attr("role", "status")
        .children(
          search.trim() === "" && state === "all"
            ? ""
            : `${entries.length} of ${summaries.length} projects`,
        ),
      failed
        ? h.div.key("problem").children(
            ProblemBanner(h, {
              title: listed === null ? "Could not load projects" : "Could not refresh projects",
              error: read.cause,
              retry: { onPress: FleetMessage.ClickedRetry(), pending: read.waiting },
            }),
          )
        : null,
      projects(),
    );
};

export const FleetNoDeps = Html.component({
  name: "Fleet",
  props: Schema.Struct({ orgId: Schema.NullOr(Ids.OrgId), waiting: Schema.Boolean }),
  model: FleetModel,
  message: FleetMessage,
  reads: { viewport: Viewport },
  queries: {
    orgs: { query: ListOrganisations, args: () => ({}) },
    organisation: {
      query: GetOrganisation,
      args: ({ props }) => (props.orgId === null ? undefined : { params: { orgId: props.orgId } }),
    },
    recipes: { query: ListRecipes, args: () => ({ query: {} }) },
    pins: { query: ListPins, args: () => ({}) },
    projects: {
      query: ListProjects,
      args: ({ props }) => (props.orgId === null ? undefined : { params: { orgId: props.orgId } }),
    },
    units: {
      queryMany: ListUnits,
      args: ({ queries }) =>
        retainedQueryValue(queries.projects)?.projects.map(({ id }) => ({
          params: { projectId: id },
        })) ?? [],
    },
    access: {
      query: CheckAccess,
      args: ({ props, queries }) => {
        const projects = retainedQueryValue(queries.projects)?.projects;
        return props.orgId === null || projects === undefined
          ? undefined
          : { checks: checksOf(props.orgId, projects) };
      },
    },
  },
}).make({
  init: ($) =>
    $.set({
      search: "",
      state: "all",
      layout: "cards",
      incidentsOpen: false,
      waited: false,
    }).run(
      ReadChoice.make({ key: LAYOUT }).pipe(
        Command.map((value) => FleetMessage.ReadLayout({ value })),
      ),
    ),
  update: {
    UpdatedSearch: ($, { search }) => $.evolve({ search }),
    PickedState: ($, { state }) => $.evolve({ state }),
    PickedLayout: ($, { layout }) =>
      $.evolve({ layout }).run(
        KeepChoice.make({ key: LAYOUT, value: layout }).pipe(Command.asNoop),
      ),
    ReadLayout: ($, { value }) => (isLayout(value) ? $.evolve({ layout: value }) : $.model),
    PressedEnter: ($) => {
      const needle = $.model.search.trim().toLowerCase();
      const { orgId } = $.props;
      const first = narrow(summariesOf($.queries), needle, $.model.state).find(
        ({ summary }) => $.model.state === "all" || summary.read === "loaded",
      );
      if (needle === "" || first === undefined) return $.model;
      const unit = first.only?.[0];
      const to =
        unit === undefined
          ? paths.project(first.summary.project.id, "servers", orgId)
          : paths.server(unit.id, "overview", orgId);
      return $.run(GoTo.make({ to }).pipe(Command.asNoop));
    },
    ToggledIncidents: ($, { open }) => $.evolve({ incidentsOpen: open }),
    WaitedEnough: ($) => $.evolve({ waited: true }),
    ClickedClear: ($) => $.evolve({ search: "", state: "all" }),
    ClickedNewProject: ($, { forServer }) =>
      $.props.orgId === null
        ? $.model
        : $.send(ShellDialogs, ask(Asked.NewProject({ orgId: $.props.orgId, forServer }))),
    PickedProject: ($, { projectId }) =>
      $.run(
        GoTo.make({ to: paths.newServer(projectId, undefined, $.props.orgId) }).pipe(
          Command.asNoop,
        ),
      ),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  subscriptions: ({ model, queries }) =>
    model.waited || retainedQueryValue(queries.projects) === null
      ? []
      : [
          Subscription.make(
            "patience",
            Stream.fromEffect(Effect.as(Effect.sleep(PATIENCE), FleetMessage.WaitedEnough())),
          ),
        ],
  view: (h, model) => {
    const { orgId, waiting } = h.props;
    const { shell } = h.reads.viewport;
    const phone = shell === "phone";
    const { orgs, projects: read, access } = h.queries;
    if (orgId === null) return NoOrgFleet(h, shell, orgs, waiting);
    const name =
      retainedQueryValue(h.queries.organisation)?.organisation.name ??
      retainedQueryValue(orgs)?.organisations.find(({ id }) => id === orgId)?.name;
    const listed = retainedQueryValue(read)?.projects ?? null;
    const failed = AsyncResult.isFailure(read);
    const summaries = summariesOf(h.queries);
    const rights = rightsIn(decisionsOf(access), listed ?? []);
    const needle = model.search.trim().toLowerCase();
    const pins = retainedQueryValue(h.queries.pins)?.projects ?? [];
    const entries = narrow(summaries, needle, model.state).map(
      (shown): ProjectOptions<FleetMessage> => ({
        shown,
        orgId,
        needle,
        pinned: pins.includes(shown.summary.project.id),
        rights: rights.of(shown.summary.project.id),
        onRetry: FleetMessage.ClickedRetry(),
      }),
    );
    const settled =
      listed !== null &&
      summaries.every((summary) => summary.read !== "loading") &&
      !AsyncResult.isInitial(access);
    const revealed = settled || (listed !== null && model.waited);
    const section = Projects(h, {
      model,
      read,
      summaries,
      entries,
      rights,
      phone,
      recipes: retainedQueryValue(h.queries.recipes)?.recipes ?? [],
    });
    const content = () => {
      if (!phone) return section;
      if (!revealed && !failed) return FleetPlaceholder(h);
      return h.div.key("phone").children(
        IncidentStrip(h, {
          orgId,
          summaries,
          open: model.incidentsOpen,
          onToggle: (open) => FleetMessage.ToggledIncidents({ open }),
        }),
        section,
      );
    };
    return Page(h, {
      shell,
      title: name ?? (phone ? undefined : "Fleet"),
      printed: true,
      artwork: undefined,
      ...(name === undefined
        ? {}
        : {
            phoneHeading: [
              WorkspaceSwitch(h, {
                key: "switch",
                props: { orgId, projectId: null, name, pinned: false },
              }),
            ],
          }),
      ...(failed && listed === null
        ? {}
        : {
            meta: ServerCounts(h, listed === null ? null : summaries),
            phoneMeta: PhoneCounts(h, revealed ? summaries : null),
          }),
      phoneActions: [AlertsBell(h, { key: "alerts", props: { orgId, round: true } })],
      children: [content()],
    });
  },
});

export const Fleet = FleetNoDeps.pipe(Component.provide(GoTo.layer));
