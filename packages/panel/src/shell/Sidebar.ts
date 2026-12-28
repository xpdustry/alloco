import { Access, type Catalog, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, type Query, Subscription, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ListPins } from "../account/shared/accountOrgNodeApi.ts";
import { pinnedFirst } from "../api/pinnedPlaces.ts";
import { GetFleet, ListOrganisations, ListProjects } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { SignOut } from "../api/session.ts";
import { CheckAccess, decisionsOf } from "../api/sharedQueries.ts";
import { Install, InstallApp, InstallWay } from "../browser/installApp.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { inSettings, paths, Route } from "../navigation/routes.ts";
import { ProjectGlyph } from "../projects/projectGlyphs.ts";
import { ProjectMenu } from "../projects/ProjectMenu.ts";
import { AllocoLogo } from "../ui/AllocoLogo.ts";
import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { failureNotice } from "../ui/notices.ts";
import { OrganisationMark } from "../ui/OrganisationMark.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { ScrollFade } from "../ui/ScrollFade.ts";
import { organisationEntries, pickedOrganisation } from "./organisationChoices.ts";
import { SettingsNav } from "./SettingsNav.ts";
import { settingsEntry } from "./settingsPages.ts";
import { Asked, ask, ShellDialogs } from "./ShellDialogs.ts";
import { PresenceLine, Release, ShellStatus } from "./shellStatus.ts";
import { NAV_BUTTON } from "./sidebarLook.ts";

const SidebarMessage = UiSchema.TaggedEnum({
  PickedOrganisation: { value: Schema.String },
  PickedAccount: { value: Schema.String },
  ClickedNewProject: {},
  ClickedRetry: {},
  LeftFleet: {},
  FoundInstall: { way: Schema.NullOr(InstallWay) },
  SettledSignOut: {},
  FailedSignOut: { problem: Problem },
});
type SidebarMessage = typeof SidebarMessage.Type;

const DIVIDED =
  "group-data-[collapsible=icon]:before:pointer-events-none group-data-[collapsible=icon]:before:absolute group-data-[collapsible=icon]:before:inset-x-2 group-data-[collapsible=icon]:before:top-0 group-data-[collapsible=icon]:before:h-px group-data-[collapsible=icon]:before:bg-sidebar-border/70";

const GROUP = "relative flex w-full min-w-0 flex-col p-2 group-data-[collapsible=icon]:px-0";

const SWITCHER = cn(
  NAV_BUTTON.base,
  NAV_BUTTON.large,
  "bg-background/40 inset-ring inset-ring-sidebar-border aria-expanded:bg-sidebar-accent aria-expanded:text-sidebar-accent-foreground",
);

type H = Html.H<SidebarMessage>;

const projectOf = (route: Route) =>
  route._tag === "Project" || route._tag === "NewServer" ? route.projectId : null;

const RowOf = <const C extends View.Children<SidebarMessage>>(h: H, key: string, children: C) =>
  h.li
    .key(key)
    .class("group/menu-item relative")
    .attrs({ "data-slot": "sidebar-menu-item", "data-sidebar": "menu-item" })
    .children(children);

const NavLink = (h: H, to: string, active: boolean) =>
  Link(h, to, "root")
    .class(NAV_BUTTON.base, NAV_BUTTON.default)
    .attrs({
      "data-slot": "sidebar-menu-button",
      "data-sidebar": "menu-button",
      "data-size": "default",
      "data-active": active ? "" : undefined,
      "aria-current": active ? "page" : undefined,
    });

const RECIPE_ROUTES: ReadonlySet<Route["_tag"]> = new Set(["Recipes", "Recipe", "NewRecipe"]);

const missingName = (read: AsyncResult.AsyncResult<unknown, unknown>) => {
  if (AsyncResult.isFailure(read)) return "Organisations unavailable";
  return AsyncResult.isInitial(read) ? "Loading…" : "No organisation";
};

const NavItem = (h: H, to: string, icon: IconName, label: string, active: boolean) =>
  RowOf(h, label, [NavLink(h, to, active).children(Icon(h, icon), h.span(label))]);

const ProjectRow = (
  h: H,
  project: Catalog.Project,
  {
    orgId,
    active,
    pinned,
    canCreate,
    canCustomize,
  }: {
    readonly orgId: Ids.OrgId;
    readonly active: boolean;
    readonly pinned: boolean;
    readonly canCreate: boolean;
    readonly canCustomize: boolean;
  },
) =>
  RowOf(h, project.id, [
    NavLink(h, paths.project(project.id, "servers", orgId), active).children(
      ProjectGlyph(h, project),
      h.span.class("flex min-w-0 flex-1 items-center gap-1.5").children(
        h.span.class("truncate").children(project.name),
        pinned
          ? Icon(h, "pin", "size-3! shrink-0 text-sidebar-foreground/50").attrs({
              role: "img",
              "aria-label": "Pinned",
              "aria-hidden": undefined,
            })
          : null,
      ),
    ),
    ProjectMenu(h, {
      key: `menu-${project.id}`,
      props: {
        project,
        pinned,
        canCreate,
        canCustomize,
        look: "sidebar",
      },
    }),
  ]).attr("data-sidebar-project", "");

const ProjectsFailed = (h: H) =>
  h.li
    .key("unread")
    .class(
      "flex flex-wrap items-baseline gap-x-2 px-2 py-1.5 text-xs text-destructive-foreground group-data-[collapsible=icon]:hidden",
    )
    .children(
      "Could not load projects",
      PlainButton(h)
        .class("touch-target relative rounded-sm underline focus-ring")
        .on("click", SidebarMessage.ClickedRetry())
        .children("Try again"),
    );

const SettingsRow = (h: H, to: string, update: boolean) =>
  RowOf(h, "settings", [
    Link(h, to)
      .class(NAV_BUTTON.base, NAV_BUTTON.default)
      .attrs({ "data-slot": "sidebar-menu-button", "data-sidebar": "menu-button" })
      .children(
        h.span
          .class("relative flex shrink-0")
          .children(
            Icon(h, "settings"),
            !update
              ? null
              : h.span.class(
                  "absolute -top-0.5 -right-0.5 hidden size-2 rounded-full bg-info ring-2 ring-sidebar group-data-[collapsible=icon]:block",
                ),
          ),
        h.span.class("min-w-0 flex-1 truncate").children("Settings"),
        !update ? null : h.span.class("shrink-0 text-xs text-info-foreground").children("1 update"),
      ),
  ]);

const Dropdown = <
  const Face extends View.Children<SidebarMessage>,
  const Footer extends View.Children<SidebarMessage>,
>(
  h: H,
  options: {
    readonly collapsed: boolean;
    readonly key: string;
    readonly top: boolean;
    readonly label: string;
    readonly entries: ReadonlyArray<MenuEntry>;
    readonly face: Face;
    readonly footer: Footer;
    readonly round: boolean;
    readonly onPick: (value: string) => SidebarMessage;
  },
) =>
  h.ul
    .key(options.key)
    .class("flex w-full min-w-0 flex-col gap-1")
    .attr("data-sidebar", "menu")
    .children(
      h.li
        .class(
          cn(
            "group/menu-item relative group-data-[state=expanded]:-mx-2",
            options.top && "group-data-[collapsible=icon]:-mx-4",
          ),
        )
        .attr("data-sidebar", "menu-item")
        .children(
          Menu(h, {
            key: options.key,
            props: {
              label: options.label,
              entries: options.entries,
              look: SWITCHER,
              attrs: {
                "data-slot": "sidebar-menu-button",
                "data-sidebar": "menu-button",
                "data-size": "lg",
                ...(options.round ? { "data-round": "" } : {}),
              },
              side: options.collapsed ? "right" : options.top ? "bottom" : "top",
              align: options.collapsed && !options.top ? "end" : "start",
              sideOffset: 6,
              popup: "w-60",
            },
            onEmit: { Picked: ({ value }) => options.onPick(value) },
            slots: { trigger: options.face, footer: options.footer },
          }),
        ),
    );

const NewProject = (h: H) =>
  Hint(h, {
    key: "new-project",
    props: {
      text: "New project",
      label: "New project",
      side: "right",
      look: "relative mb-1 flex size-6 shrink-0 items-center justify-center self-end rounded-md p-0 text-sidebar-foreground focus-ring-inset group-data-[collapsible=icon]:hidden after:absolute after:-inset-1 after:hidden hover:bg-sidebar-accent hover:text-sidebar-accent-foreground pointer-coarse:mb-0 pointer-coarse:size-9 pointer-coarse:self-center pointer-coarse:after:block [&>svg]:size-4",
      attrs: { "data-sidebar": "group-action" },
    },
    onEmit: { Pressed: () => SidebarMessage.ClickedNewProject() },
    slots: { content: Icon(h, "plus") },
  });

const NoProjects = (h: H) =>
  h.li
    .key("empty")
    .class("px-2 py-1.5 text-xs text-sidebar-foreground/60 group-data-[collapsible=icon]:hidden")
    .children("No projects yet");

const accountEntries = (model: {
  readonly install: typeof InstallWay.Type | null;
  readonly leaving: boolean;
}): ReadonlyArray<MenuEntry> => [
  { value: "account", label: "Account & tokens", icon: "key" },
  ...(model.install === null
    ? []
    : [{ value: "install", label: "Install app", icon: "download" } as const]),
  {
    value: "sign-out",
    label: model.leaving ? "Signing out…" : "Sign out",
    icon: "logout",
    separated: true,
    disabled: model.leaving,
  },
];

const OrganisationFace = (h: H, organisation: Parameters<typeof OrganisationMark>[1] | undefined) =>
  organisation === undefined
    ? h.span
        .class("grid size-8 shrink-0 place-items-center rounded-lg bg-muted")
        .children(Icon(h, "building"))
    : OrganisationMark(h, organisation);

const collapsing = (open: boolean, settings: boolean) => {
  if (open) return "";
  return settings ? "offcanvas" : "icon";
};

const sidebarProjects = (reads: {
  readonly fleet: Query.Result<typeof GetFleet>;
  readonly projects: Query.Result<typeof ListProjects>;
  readonly access: Query.Result<typeof CheckAccess>;
  readonly pins: Query.Result<typeof ListPins>;
}) => {
  const fleet = retainedQueryValue(reads.fleet);
  const decisions = decisionsOf(reads.access);
  const listed = retainedQueryValue(reads.projects)?.projects;
  const rows =
    fleet?.projects ??
    listed?.map((project, i) => ({
      project,
      canCreate: decisions?.[1 + i * 2]?.status === "allow",
      canCustomize: decisions?.[2 + i * 2]?.status === "allow",
    }));
  const pins = retainedQueryValue(reads.pins)?.projects ?? [];
  return {
    canCreateProject: fleet?.canCreateProject ?? decisions?.[0]?.status === "allow",
    projects: pinnedFirst(rows ?? [], pins, ({ project }) => project.id),
    pins,
    empty: rows?.length === 0,
    failed: AsyncResult.isFailure(reads.fleet) || AsyncResult.isFailure(reads.projects),
  };
};

export const Sidebar = Html.component({
  name: "Sidebar",
  props: Schema.Struct({
    me: Access.Me,
    orgId: Schema.NullOr(Ids.OrgId),
    route: Route,
    open: Schema.Boolean,
    status: ShellStatus,
  }),
  model: Schema.Struct({
    install: Schema.NullOr(InstallWay),
    leaving: Schema.Boolean,
    /** Share the initial Fleet read until another page has loaded just the project list. */
    startedOnFleet: Schema.Boolean,
    leftFleet: Schema.Boolean,
  }),
  message: SidebarMessage,
  queries: {
    organisations: { query: ListOrganisations, args: () => ({}) },
    projects: {
      query: ListProjects,
      args: ({ props: { orgId, route }, model }) =>
        orgId !== null && (route._tag !== "Fleet" || model.leftFleet || !model.startedOnFleet)
          ? { params: { orgId } }
          : undefined,
    },
    access: {
      query: CheckAccess,
      args: ({ props: { orgId }, queries }) => {
        const listed = retainedQueryValue(queries.projects)?.projects;
        if (orgId === null || listed === undefined) return undefined;
        return {
          checks: [
            { action: "project.create", targets: { org: orgId } } as const,
            ...listed.flatMap(
              ({ id }) =>
                [
                  { action: "unit.create", targets: { project: id } },
                  { action: "project.update", targets: { project: id } },
                ] as const,
            ),
          ],
        };
      },
    },
    fleet: {
      query: GetFleet,
      args: ({ props: { orgId }, queries, model }) =>
        orgId !== null &&
        model.startedOnFleet &&
        AsyncResult.isInitial(queries.access) &&
        !AsyncResult.isFailure(queries.projects)
          ? { params: { orgId } }
          : undefined,
    },
    pins: { query: ListPins, args: () => ({}) },
  },
}).make({
  init: ($) => ({
    install: null,
    leaving: false,
    startedOnFleet: $.props.route._tag === "Fleet",
    leftFleet: false,
  }),
  onPropsChange: (props, previous) =>
    previous.route._tag === "Fleet" && props.route._tag !== "Fleet"
      ? SidebarMessage.LeftFleet()
      : undefined,
  update: {
    LeftFleet: ($) => $.evolve({ leftFleet: true }),
    FoundInstall: ($, { way }) => $.evolve({ install: way }),
    PickedOrganisation: ($, { value }) => {
      const picked = pickedOrganisation(value);
      return picked === null
        ? $.send(ShellDialogs, ask(Asked.NewOrganisation()))
        : $.run(GoTo.make({ to: picked }).pipe(Command.asNoop));
    },
    PickedAccount: ($, { value }) => {
      if (value === "install")
        return $.model.install === "ios"
          ? $.send(ShellDialogs, ask(Asked.InstallHelp()))
          : $.run(Install.make().pipe(Command.asNoop));
      if (value === "account") return $.run(GoTo.make({ to: paths.account }).pipe(Command.asNoop));
      return $.model.leaving
        ? $.model
        : $.evolve({ leaving: true }).run(
            SignOut.make({}).pipe(
              Command.match({
                onSuccess: () => SidebarMessage.SettledSignOut(),
                onFailure: (error) => SidebarMessage.FailedSignOut({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    ClickedNewProject: ($) =>
      $.props.orgId === null
        ? $.model
        : $.send(ShellDialogs, ask(Asked.NewProject({ orgId: $.props.orgId, forServer: false }))),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
    SettledSignOut: ($) => $.model,
    FailedSignOut: ($, { problem }) =>
      $.evolve({ leaving: false }).send(
        ToastProvider,
        failureNotice("Could not sign out", problem),
      ),
  },
  subscriptions: () => [
    Subscription.make(
      "install",
      Stream.unwrap(Effect.map(InstallApp, ({ ways }) => ways)).pipe(
        Stream.map((way) => SidebarMessage.FoundInstall({ way })),
      ),
    ),
  ],
  view: (h, model) => {
    const { me, orgId, route, open, status } = h.props;
    const settings = inSettings(route);
    const collapsed = !open;
    const organisations = retainedQueryValue(h.queries.organisations)?.organisations ?? null;
    const organisation = organisations?.find(({ id }) => id === orgId);
    const { canCreateProject, projects, pins, empty, failed } = sidebarProjects(h.queries);
    const { username } = me.person;

    const name = organisation?.name ?? missingName(h.queries.organisations);

    const app = [
      h.div
        .key("header")
        .class("flex flex-col gap-2 p-2 group-data-[collapsible=icon]:px-(--sidebar-rail-inset)")
        .attrs({ "data-slot": "sidebar-header", "data-sidebar": "header" })
        .children(
          h.div.class("flex h-8 items-center pl-1").children(AllocoLogo(h, open)),
          Dropdown(h, {
            collapsed,
            key: "organisations",
            top: true,
            label: `Switch organisation, ${name}`,
            entries: organisationEntries(
              organisations ?? [],
              orgId,
              me.viewing === null && me.node.includes("node.orgs"),
            ),
            round: false,
            footer: [],
            onPick: (value) => SidebarMessage.PickedOrganisation({ value }),
            face: [
              OrganisationFace(h, organisation),
              h.span
                .class("grid min-w-0 flex-1 text-left leading-tight")
                .children(h.span.class("truncate text-sm font-medium").children(name)),
              Icon(h, "chevronsUpDown", "ml-auto opacity-60 group-data-[collapsible=icon]:hidden"),
            ],
          }),
        ),
      h.nav
        .key("content")
        .class(
          "no-scrollbar flex min-h-0 flex-1 flex-col gap-0 overflow-auto group-data-[collapsible=icon]:overflow-x-hidden",
        )
        .attrs({ "data-slot": "sidebar-content", "data-sidebar": "content", "aria-label": "Main" })
        .onMount(ScrollFade())
        .children(
          h.div.class("flex min-h-full flex-col").children(
            h.div
              .class(GROUP)
              .attr("data-sidebar", "group")
              .children(
                h.ul
                  .class("flex w-full min-w-0 flex-col gap-1 text-sm")
                  .attr("data-sidebar", "menu")
                  .children(
                    orgId === null
                      ? []
                      : [
                          NavItem(h, paths.home(orgId), "layers", "Fleet", route._tag === "Fleet"),
                          NavItem(
                            h,
                            paths.feed(orgId),
                            "activity",
                            "Activity",
                            route._tag === "Feed",
                          ),
                        ],
                    NavItem(h, paths.recipes, "book", "Recipes", RECIPE_ROUTES.has(route._tag)),
                  ),
              ),
            orgId === null
              ? null
              : h.div
                  .key("projects")
                  .class(cn(GROUP, DIVIDED))
                  .attr("data-sidebar", "group")
                  .children(
                    h.div
                      .class(
                        "flex h-8 shrink-0 items-center justify-between rounded-md pr-0.5 pl-2 text-xs font-medium text-sidebar-foreground/70 transition-[height,opacity] duration-250 ease-panel group-data-[collapsible=icon]:pointer-events-none group-data-[collapsible=icon]:h-0 group-data-[collapsible=icon]:pl-6 group-data-[collapsible=icon]:opacity-0 motion-reduce:transition-none pointer-coarse:h-11 pointer-coarse:pr-1 desk:overflow-clip",
                      )
                      .attr("data-sidebar", "group-label")
                      .children("Projects", canCreateProject ? NewProject(h) : null),
                    h.ul
                      .class("flex w-full min-w-0 flex-col gap-1 text-sm")
                      .attr("data-sidebar", "menu")
                      .children(
                        projects.map(({ project, canCreate, canCustomize }) =>
                          ProjectRow(h, project, {
                            orgId,
                            active: projectOf(route) === project.id,
                            pinned: pins.includes(project.id),
                            canCreate,
                            canCustomize,
                          }),
                        ),
                        empty ? NoProjects(h) : null,
                        failed ? ProjectsFailed(h) : null,
                      ),
                  ),
          ),
        ),
      h.div
        .key("footer")
        .class(
          "flex flex-col gap-2 border-t border-transparent p-2 group-data-[collapsible=icon]:px-0 group-data-[state=expanded]:border-sidebar-border",
        )
        .attrs({ "data-slot": "sidebar-footer", "data-sidebar": "footer" })
        .children(
          h.ul
            .class("flex w-full min-w-0 flex-col gap-1")
            .attr("data-sidebar", "menu")
            .children(SettingsRow(h, settingsEntry(me, orgId), status.update !== null)),
          Dropdown(h, {
            collapsed,
            key: "account",
            top: false,
            label: `Account menu, ${username}`,
            round: true,
            entries: accountEntries(model),
            onPick: (value) => SidebarMessage.PickedAccount({ value }),
            face: [
              h.span
                .class(
                  "flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-semibold text-muted-foreground ring-1 ring-border",
                )
                .attrs({ "aria-hidden": "true", "data-slot": "avatar" })
                .children(username.charAt(0).toUpperCase()),
              h.span
                .class("grid min-w-0 flex-1 text-left leading-tight")
                .children(
                  h.span.class("truncate text-sm font-medium").children(username),
                  PresenceLine(h, status),
                ),
              Icon(h, "chevronsUpDown", "ml-auto opacity-60 group-data-[collapsible=icon]:hidden"),
            ],
            footer: [
              h.p
                .class(
                  "mt-1 flex min-w-0 gap-2 border-t px-2 pt-1.5 pb-1 text-2xs text-muted-foreground",
                )
                .children(Release(h, status)),
            ],
          }),
        ),
    ];

    return h.div
      .key("sidebar")
      .class("group peer text-sidebar-foreground [--sidebar-rail-inset:1rem]")
      .attrs({
        "data-slot": "sidebar",
        "data-variant": "inset",
        "data-state": open ? "expanded" : "collapsed",
        "data-collapsible": collapsing(open, settings),
        "data-side": "left",
      })
      .children(
        h.div
          .class(
            "relative w-(--sidebar-width) bg-transparent transition-[width] duration-250 ease-panel group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4)))] group-data-[collapsible=offcanvas]:w-0 group-data-[state=collapsed]:delay-35 motion-reduce:transition-none motion-reduce:delay-0",
          )
          .attr("data-slot", "sidebar-gap"),
        h.div
          .class(
            "absolute inset-y-0 left-0 z-10 flex w-(--sidebar-width) overflow-clip p-2 transition-[left,right,width] duration-250 ease-panel group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4)))] group-data-[collapsible=icon]:px-0 group-data-[collapsible=offcanvas]:left-[calc(var(--sidebar-width)*-1)] group-data-[state=collapsed]:delay-35 motion-reduce:transition-none motion-reduce:delay-0",
          )
          .attrs({ "data-slot": "sidebar-container", "data-side": "left" })
          .children(
            h.div
              .class(
                "flex size-full flex-col bg-sidebar group-data-[state=expanded]:min-w-[calc(var(--sidebar-width)-(--spacing(4)))]",
              )
              .attrs({ "data-slot": "sidebar-inner", "data-sidebar": "sidebar" })
              .children(
                h.div
                  .class("flex min-h-0 w-full flex-1 flex-col")
                  .attrs({
                    "data-sidebar-panel": "app",
                    "data-shown": settings ? undefined : "",
                    inert: settings ? "" : undefined,
                  })
                  .children(app),
                h.div
                  .class(
                    "absolute inset-y-2 left-2 z-1 flex w-60 flex-col rounded-xl bg-background shadow-sm ring-1 ring-foreground/6",
                  )
                  .attrs({
                    "data-sidebar-panel": "settings",
                    "data-shown": settings ? "" : undefined,
                    inert: !settings || collapsed ? "" : undefined,
                  })
                  .children(
                    SettingsNav(h, {
                      key: "settings",
                      props: {
                        me,
                        orgId,
                        organisation: organisation?.name ?? null,
                        node: status.node,
                        route,
                        update: status.update !== null,
                      },
                    }),
                  ),
              ),
          ),
      );
  },
});
