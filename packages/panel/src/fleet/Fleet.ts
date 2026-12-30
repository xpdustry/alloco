import { Ids, SessionEndpoints } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { AlertsBell } from "../alerts/AlertsBell.ts";
import { pinnedFirst } from "../api/pinnedFirst.ts";
import { GetFleet } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { KeepChoice, ReadChoice } from "../browser/localChoices.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { Asked, ask, ShellDialogs } from "../shell/ShellDialogs.ts";
import { WorkspaceSwitch } from "../shell/WorkspaceSwitch.ts";
import { StatusDot } from "../ui/Badge.ts";
import { Button, buttonLook } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Card } from "../ui/Card.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FocusOnClick } from "../ui/FilterField.ts";
import { GroupHead } from "../ui/Group.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Menu } from "../ui/Menu.ts";
import { NoMatch } from "../ui/NoMatch.ts";
import { Page } from "../ui/Page.ts";
import { ViewPicker } from "../ui/ViewPicker.ts";
import { type ShellKind, Viewport } from "../ui/Viewport.ts";
import { countStates, narrow, STATE_FILTERS, StateFilter, type Summary } from "./fleetView.ts";
import { IncidentStrip, PhoneCounts, PhoneProjects } from "./PhoneFleet.ts";
import { ProjectCard, ProjectList, type ProjectOptions } from "./ProjectEntry.ts";
import { StateMenu } from "./StateMenu.ts";

const LAYOUT = "alloco_desktop_fleet_view";
const Layout = Schema.Literals(["cards", "list"]);
const isLayout = Schema.is(Layout);

const FleetMessage = UiSchema.TaggedEnum({
  PickedState: { state: StateFilter },
  PickedLayout: { layout: Layout },
  ReadLayout: { value: Schema.NullOr(Schema.String) },
  ToggledIncidents: { open: Schema.Boolean },
  ClickedClear: {},
  ClickedNewProject: { forServer: Schema.Boolean },
  PickedProject: { projectId: Ids.ProjectId },
});
type FleetMessage = typeof FleetMessage.Type;

const summariesOf = (read: Query.Result<typeof GetFleet>, pins: ReadonlyArray<Ids.ProjectId>) =>
  pinnedFirst(retainedQueryValue(read)?.projects ?? [], pins, ({ project }) => project.id);

const NoOrganisation = <M>(h: Html.H<M>) =>
  EmptyState(h, {
    icon: "folder",
    title: "You are not in an organisation yet",
    description: "Ask an organisation owner for an invite link to get started.",
    className: "py-24",
  });

const FleetModel = Schema.Struct({
  state: StateFilter,
  layout: Layout,
  incidentsOpen: Schema.Boolean,
});
type FleetModel = typeof FleetModel.Type;
type H = Html.H<FleetMessage>;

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
  canCreateProject: boolean,
  phone: boolean,
) => {
  // Beside the other buttons, a phone has room for the words, and the narrowest only for the icon.
  const children = phone
    ? [
        Icon(h, "plus", "min-[23rem]:hidden"),
        h.span.class("max-[23rem]:sr-only").children("New server"),
      ]
    : [Icon(h, "plus"), "New server"];
  if (summaries.length === 0)
    return canCreateProject
      ? Button(h, {
          variant: "brand",
          onPress: FleetMessage.ClickedNewProject({ forServer: true }),
          children,
        })
      : null;
  const variant = phone ? "outline" : "default";
  const allowed = summaries.filter(({ canCreate }) => canCreate);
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

const NoProjectMatch = (h: H, { state }: FleetModel) =>
  Card(h).children(
    NoMatch(h, { title: STATE_FILTERS[state].none, onClear: FleetMessage.ClickedClear() }),
  );

const Toolbar = (h: H, { state, layout }: FleetModel, phone: boolean) => [
  phone
    ? null
    : ViewPicker(h, {
        label: "Project view",
        // Its row starts here when narrow and ends here when wide, so a longer filter never moves it.
        className: "@3xl/group:order-last",
        views: Layout.literals,
        value: layout,
        onPick: (next) => FleetMessage.PickedLayout({ layout: next }),
      }),
  StateMenu(h, {
    state,
    iconOnly: phone,
    onPick: (next) => FleetMessage.PickedState({ state: next }),
  }),
  phone || state === "all"
    ? null
    : Button(h, {
        variant: "ghost",
        className: "text-muted-foreground",
        onPress: FleetMessage.ClickedClear(),
        children: [Icon(h, "close"), "Clear"],
      }).onMount(FocusOnClick({ target: "h2[tabindex]" })),
];

const Entries = (h: H, entries: ReadonlyArray<ProjectOptions>, layout: FleetModel["layout"]) =>
  layout === "list"
    ? ProjectList(h, entries)
    : h.div
        .key("cards")
        .class("grid gap-3 @xl:grid-cols-2 @min-[58rem]:grid-cols-3 @min-[82rem]:grid-cols-4")
        .children(entries.map((entry) => ProjectCard(h, entry)));

const countWords = (label: string, count: number) =>
  `${count} ${label === "Unexpected stop" && count > 1 ? "unexpected stops" : label.toLowerCase()}`;

const ServerCounts = (h: H, summaries: ReadonlyArray<Summary> | null) => {
  if (summaries === null) return ["\u00a0"];
  const counts = countStates(summaries.flatMap(({ units }) => units));
  if (counts.length === 0) return ["No servers yet"];
  return counts.map(({ label, tone, count }) =>
    h.span
      .key(label)
      .class("inline-flex items-center gap-1.5")
      .children(StatusDot(h, tone, "size-1.5"), countWords(label, count)),
  );
};

/** Nothing to read or press shows before incidents are known, because they push the rest down. */
const Loading = (h: H) =>
  h.div
    .key("loading")
    .class("grid place-items-center py-24")
    .attrs({ role: "status", "aria-label": "Loading servers", "data-awaited": "" })
    .children(Spinner(h, "text-muted-foreground"));

const NoOrgFleet = (h: H, shell: ShellKind, waiting: boolean) => {
  const phone = shell === "phone";
  return Page(h, {
    shell,
    title: waiting && phone ? undefined : "Fleet",
    printed: true,
    artwork: undefined,
    meta: waiting ? ["\u00a0"] : [],
    children: [waiting ? Loading(h) : NoOrganisation(h)],
  });
};

interface Section {
  readonly model: FleetModel;
  readonly read: Query.Result<typeof GetFleet>;
  readonly summaries: ReadonlyArray<Summary>;
  readonly entries: ReadonlyArray<ProjectOptions>;
  readonly phone: boolean;
}

const Projects = (h: H, { model, read, summaries, entries, phone }: Section) => {
  const { state } = model;
  const fleet = retainedQueryValue(read);
  const failed = AsyncResult.isFailure(read);
  const empty = summaries.length === 0;
  const projects = () => {
    if (fleet === null) return failed ? null : Loading(h);
    if (empty) return NoProjects(h, fleet.canCreateProject);
    if (entries.length === 0) return NoProjectMatch(h, model);
    if (!phone) return Entries(h, entries, model.layout);
    return PhoneProjects(h, entries);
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
        ...(empty || phone ? {} : { toolbar: Toolbar(h, model, false) }),
        actions: [
          ...(empty || !phone ? [] : Toolbar(h, model, true)),
          fleet?.canCreateProject === true ? NewProject(h, phone) : null,
          fleet === null ? null : NewServer(h, summaries, fleet.canCreateProject, phone),
        ],
      }),
      h.span
        .class("sr-only")
        .attr("role", "status")
        .children(state === "all" ? "" : `${entries.length} of ${summaries.length} projects`),
      failed
        ? h.div.key("problem").children(
            ProblemBanner(h, {
              title: fleet === null ? "Could not load projects" : "Could not refresh projects",
              error: read.cause,
              retry: { pending: read.waiting },
            }),
          )
        : null,
      projects(),
    );
};

export const Fleet = Html.component({
  name: "Fleet",
  props: Schema.Struct({
    orgId: Schema.NullOr(Ids.OrgId),
    waiting: Schema.Boolean,
    me: SessionEndpoints.MeSnapshot,
  }),
  model: FleetModel,
  message: FleetMessage,
  reads: { viewport: Viewport },
  queries: {
    fleet: {
      query: GetFleet,
      args: ({ props }) => (props.orgId === null ? undefined : { params: { orgId: props.orgId } }),
    },
  },
}).make({
  init: ($) =>
    $.set({
      state: "all",
      layout: "cards",
      incidentsOpen: false,
    }).run(
      ReadChoice.make({ key: LAYOUT }).pipe(
        Command.map((value) => FleetMessage.ReadLayout({ value })),
      ),
    ),
  update: {
    PickedState: ($, { state }) => $.evolve({ state }),
    PickedLayout: ($, { layout }) =>
      $.evolve({ layout }).run(
        KeepChoice.make({ key: LAYOUT, value: layout }).pipe(Command.asNoop),
      ),
    ReadLayout: ($, { value }) => (isLayout(value) ? $.evolve({ layout: value }) : $.model),
    ToggledIncidents: ($, { open }) => $.evolve({ incidentsOpen: open }),
    ClickedClear: ($) => $.evolve({ state: "all" }),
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
  },
  view: (h, model) => {
    const { orgId, waiting, me } = h.props;
    const { shell } = h.reads.viewport;
    const phone = shell === "phone";
    const { fleet: read } = h.queries;
    if (orgId === null) return NoOrgFleet(h, shell, waiting);
    const name = me.organisations.find(({ id }) => id === orgId)?.name;
    const fleet = retainedQueryValue(read);
    const failed = AsyncResult.isFailure(read);
    const pins = me.pins.projects;
    const summaries = summariesOf(read, pins);
    const entries = narrow(summaries, model.state).map((shown): ProjectOptions => ({
      shown,
      orgId,
      pinned: pins.includes(shown.summary.project.id),
    }));
    const section = Projects(h, {
      model,
      read,
      summaries,
      entries,
      phone,
    });
    const content = () => {
      if (!phone) return section;
      if (fleet === null && !failed) return Loading(h);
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
                props: { name, pinned: false },
              }),
            ],
          }),
      ...(failed && fleet === null
        ? {}
        : {
            meta: ServerCounts(h, fleet === null ? null : summaries),
            phoneMeta: PhoneCounts(h, fleet === null ? null : summaries),
          }),
      phoneActions: [AlertsBell(h, { key: "alerts", props: { orgId, round: true } })],
      children: [content()],
    });
  },
});
