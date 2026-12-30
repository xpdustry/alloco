import { Ids, SessionEndpoints } from "@alloco/contract";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Head, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ScrollArea } from "effect/ui/kit";

import { AccountOrgNodeClient, GetSystemUpdate, ListTokens } from "../access/accountOrgNodeApi.ts";
import { UpdatePin } from "../account/accountCommands.ts";
import { ViewAsBanner } from "../account/ViewAsBanner.ts";
import { AlertBanner } from "../alerts/AlertBanner.ts";
import { ConsoleFeed } from "../api/ConsoleFeed.ts";
import { CONNECTING, Liveness, LiveEvents } from "../api/LiveEvents.ts";
import { GetUnit, QueriesLive } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ServerClient } from "../api/ServerApi.ts";
import { DeleteUnit, PowerUnit, RenameUnit } from "../api/serverCommands.ts";
import {
  CheckAccess,
  GetNodeIdentity,
  GetOrganisation,
  GetProject,
  GetRecipe,
  ListVolumes,
  ResolveLink,
} from "../api/sharedQueries.ts";
import { UnitMetrics } from "../api/UnitMetrics.ts";
import { ListUnitRuns } from "../api/unitRuns.ts";
import { EscapeLayers } from "../browser/escapeLayers.ts";
import { KeepChoice, ReadChoice } from "../browser/localChoices.ts";
import { FileTransfers } from "../files/fileTransfers.ts";
import { ExpandAddress, GoTo, LeaveSettings, Place } from "../navigation/Navigation.ts";
import { inSettings, orgOf, parseRoute, type Route } from "../navigation/routes.ts";
import { isHeld, moveBetween, screenIn } from "../navigation/screenMove.ts";
import { projectsRecipesLayer } from "../projects/projectsRecipesApi.ts";
import { LeaveServer } from "../server/LeaveServer.ts";
import { DeployUnit, GetUnitSource } from "../server/settings/unitSourceApi.ts";
import { Announcer } from "../ui/Announcer.ts";
import { LazyPending } from "../ui/LazyPending.ts";
import { Toaster } from "../ui/toasts.ts";
import { Viewport } from "../ui/Viewport.ts";
import { arrivalAt, heldTooLong } from "./arrivals.ts";
import { crumbsOf, labelOf, type Names, titleOf } from "./crumbs.ts";
import { Dock } from "./Dock.ts";
import { backupsOpsAlertsHistoryLayer } from "./feedLayer.ts";
import { isCut, LivePill } from "./LivePill.ts";
import { PanelPalette } from "./PanelPalette.ts";
import { Rehearsal, rehearsed } from "./Rehearsal.ts";
import { FollowPlaces } from "./screenMotion.ts";
import { screenOf } from "./screens.ts";
import { ServerJump } from "./ServerJump.ts";
import { settingsGroups, type SettingsGroup } from "./settingsPages.ts";
import { ShellDialogs } from "./ShellDialogs.ts";
import type { ShellStatus } from "./shellStatus.ts";
import { Sidebar } from "./Sidebar.ts";
import { SidebarKeys } from "./SidebarKeys.ts";
import { TopBar } from "./TopBar.ts";
import { UnsavedPill } from "./UnsavedPill.ts";
import { WorkspaceSheet } from "./WorkspaceSwitch.ts";

const AskedDialogs = Component.lazy("AskedDialogs", () =>
  import("./GlobalDialogs.ts").then((module) => module.AskedDialogs),
);

const LAST_ORG = "alloco_last_org";
const RAIL = "alloco_sidebar";

/** What the next screen has: its heading and code, and the rest that it loads first. */
const READY = { heading: Schema.Boolean, rest: Schema.Boolean };

const ShellMessage = UiSchema.TaggedEnum({
  ChangedLiveness: { live: Liveness },
  WaitedLiveness: {},
  Moved: { place: Place },
  Readied: {
    place: Place,
    part: Schema.Struct({
      heading: Schema.optionalKey(Schema.Boolean),
      rest: Schema.optionalKey(Schema.Boolean),
    }),
  },
  ReadLastOrg: { value: Schema.NullOr(Schema.String) },
  ReadRail: { value: Schema.NullOr(Schema.String) },
  ToggledSidebar: {},
  ChangedPalette: { open: Schema.Boolean },
  ChangedJump: { open: Schema.Boolean },
  JumpedToPalette: {},
  PressedSkip: {},
});

const isOrgId = Schema.is(Ids.OrgId);

/** A phone's notice takes a line of its own, so it waits out a quick reconnect. */
const WaitLiveness = Command.make("WaitLiveness", {}, () =>
  Effect.as(Effect.sleep(Duration.seconds(1)), ShellMessage.WaitedLiveness()),
);

const FocusMain = Command.make("FocusMain", {}, () =>
  Effect.sync(() => document.getElementById("main")?.focus()),
);

const follow = Subscription.make(
  "live",
  Stream.unwrap(Effect.map(LiveEvents, (events) => events.follow)).pipe(
    Stream.map((live) => ShellMessage.ChangedLiveness({ live })),
  ),
);

const arrive = (shown: Place, place: Place, rail: ReadonlyArray<SettingsGroup>) => {
  const within = screenIn(place) === screenIn(shown);
  return Subscription.make("arrival", [place.path, place.search, place.entry], () =>
    samePlace(shown, place)
      ? Stream.never
      : arrivalAt(routeOf(place), { within, rail }).pipe(
          Stream.map(() => ShellMessage.Readied({ place, part: { heading: true } })),
          Stream.merge(
            Stream.map(heldTooLong, () =>
              ShellMessage.Readied({ place, part: { heading: true, rest: true } }),
            ),
          ),
        ),
  );
};

const DesktopKeysEvents = UiSchema.TaggedEnum({ ToggledSidebar: {} });

const hearToggles = Subscription.make(
  "sidebar-toggles",
  Stream.unwrap(Effect.map(SidebarKeys, ({ presses }) => presses)).pipe(
    Stream.map(() => DesktopKeysEvents.ToggledSidebar()),
  ),
);

/** What only a desktop listens for. */
const DesktopKeys = Html.component({
  name: "DesktopKeys",
  model: Schema.Struct({}),
  message: DesktopKeysEvents,
  events: DesktopKeysEvents,
}).make({
  init: () => ({}),
  update: { ToggledSidebar: ($) => $.emit(DesktopKeysEvents.ToggledSidebar()) },
  subscriptions: () => [hearToggles],
  view: (h) => h.div.attr("hidden", ""),
});

const projectIdOf = (route: Route) =>
  route._tag === "Project" || route._tag === "NewServer" ? route.projectId : null;

const routeOf = ({ path, search }: Place) => parseRoute(path + search);

const samePlace = (a: Place, b: Place) =>
  a.path === b.path && a.search === b.search && a.entry === b.entry;

/** The organisation that a place outside any stands in for. */
const homeOf = (
  organisations: ReadonlyArray<{ readonly id: Ids.OrgId }>,
  last: Ids.OrgId | null | undefined,
) =>
  last === undefined && organisations.length > 1
    ? null
    : ((organisations.find(({ id }) => id === last) ?? organisations[0])?.id ?? null);

const orgOfPlace = (
  route: Route,
  me: typeof SessionEndpoints.MeSnapshot.Type,
  project: { readonly organisationId: Ids.OrgId } | null,
  last: Ids.OrgId | null | undefined,
) =>
  orgOf(route) ??
  (route._tag === "Server" || projectIdOf(route) !== null ? project?.organisationId : null) ??
  homeOf(me.organisations, last);

const shownOrgOf = (
  { shown, shownOrg }: { readonly shown: Place; readonly shownOrg: Ids.OrgId | null | undefined },
  me: typeof SessionEndpoints.MeSnapshot.Type,
  project: { readonly organisationId: Ids.OrgId } | null,
) => orgOf(routeOf(shown)) ?? project?.organisationId ?? homeOf(me.organisations, shownOrg);

type Read<A> = AsyncResult.AsyncResult<A, unknown>;

/** The names that a route's heading and crumbs show, as far as they are read. */
const namesOf = (
  route: Route,
  reads: {
    readonly project: Read<{ readonly project: NonNullable<Names["project"]> }>;
    readonly unit: Read<{ readonly unit: { readonly name: string } }>;
    readonly recipe: Read<{ readonly recipe: { readonly name: string } }>;
    readonly tokens: Read<{
      readonly tokens: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    }>;
  },
): Names => {
  const token =
    route._tag === "AgentToken"
      ? retainedQueryValue(reads.tokens)?.tokens.find(({ id }) => id === route.tokenId)
      : undefined;
  return {
    project: retainedQueryValue(reads.project)?.project ?? null,
    unit: retainedQueryValue(reads.unit)?.unit.name ?? null,
    recipe: retainedQueryValue(reads.recipe)?.recipe.name ?? null,
    token: token?.name ?? null,
  };
};

const isWithinOrg = (route: Route) =>
  !inSettings(route) && "orgId" in route && !(route._tag === "Fleet" && route.orgId === null);

const statusOf = (
  live: Liveness,
  identity: Read<{
    readonly node: {
      readonly name: string;
      readonly version: string;
      readonly availableVersion: string | null;
    };
  }>,
): ShellStatus => {
  const node = retainedQueryValue(identity)?.node;
  return {
    live,
    node: node?.name ?? null,
    version: node?.version ?? null,
    update: node?.availableVersion ?? null,
  };
};

const showsAlerts = (me: typeof SessionEndpoints.MeSnapshot.Type) =>
  me.viewing === null && me.node.includes("node.settings");

/** Nothing is asked, or the shell itself shows it. */
const isAskedHere = (asked: { readonly _tag: string } | null) =>
  asked === null || asked._tag === "SwitchServer" || asked._tag === "SwitchWorkspace";

const SkipLink = (h: Html.H<typeof ShellMessage.Type>) =>
  h.a
    .key("skip")
    .class(
      "fixed -top-12 left-2 z-50 rounded-md border bg-background px-3 py-2 text-sm font-medium outline-none focus:top-2 focus:border-ring focus:ring-3 focus:ring-ring/35",
    )
    .attr("href", "#main")
    .on("click", ShellMessage.PressedSkip(), { preventDefault: true })
    .children("Skip to content");

const ShellNoDeps = Html.component({
  name: "Shell",
  props: Schema.Struct({ place: Place, me: SessionEndpoints.MeSnapshot, mac: Schema.Boolean }),
  model: Schema.Struct({
    /** The place on screen: the one before the address until that one is ready. */
    shown: Place,
    /** What the place in the address already has while it is not on screen. */
    ready: Schema.Struct(READY),
    live: Liveness,
    noticed: Schema.Boolean,
    /** The organisation this browser showed last, undefined until it is read. */
    lastOrg: Schema.UndefinedOr(Schema.NullOr(Ids.OrgId)),
    /** `lastOrg` as it was for the place on screen. */
    shownOrg: Schema.UndefinedOr(Schema.NullOr(Ids.OrgId)),
    /** Null until it is read. */
    rail: Schema.NullOr(Schema.Boolean),
    /** Settings folds its sidebar away whole, and leaves the rail as it was. */
    away: Schema.Boolean,
    palette: Schema.Boolean,
    jump: Schema.Boolean,
  }),
  message: ShellMessage,
  reads: { viewport: Viewport },
  queries: {
    unit: {
      query: GetUnit,
      args: ({ model }) => {
        const route = routeOf(model.shown);
        return route._tag === "Server" ? { params: { unitId: route.unitId } } : undefined;
      },
    },
    project: {
      query: GetProject,
      args: ({ model, queries }) => {
        const route = routeOf(model.shown);
        const projectId =
          route._tag === "Server"
            ? retainedQueryValue(queries.unit)?.unit.projectId
            : (projectIdOf(route) ?? undefined);
        return projectId === undefined ? undefined : { params: { projectId } };
      },
    },
    recipe: {
      query: GetRecipe,
      args: ({ model }) => {
        const route = routeOf(model.shown);
        return route._tag === "Recipe" ? { params: { recipeId: route.recipeId } } : undefined;
      },
    },
    tokens: {
      query: ListTokens,
      args: ({ model }) => (routeOf(model.shown)._tag === "AgentToken" ? {} : undefined),
    },
    identity: { query: GetNodeIdentity, args: () => ({}) },
  },
}).make({
  init: ($) => {
    const visited = orgOf(parseRoute($.props.place.path));
    const next = $.set({
      shown: $.props.place,
      ready: { heading: false, rest: false },
      live: CONNECTING,
      noticed: false,
      lastOrg: visited ?? undefined,
      shownOrg: visited ?? undefined,
      rail: null,
      away: false,
      palette: false,
      jump: false,
    }).run(
      ReadChoice.make({ key: RAIL }).pipe(Command.map((value) => ShellMessage.ReadRail({ value }))),
    );
    if ($.props.me.viewing !== null)
      return visited === null ? next.evolve({ lastOrg: null, shownOrg: null }) : next;
    return visited === null
      ? next.run(
          ReadChoice.make({ key: LAST_ORG }).pipe(
            Command.map((value) => ShellMessage.ReadLastOrg({ value })),
          ),
        )
      : next.run(KeepChoice.make({ key: LAST_ORG, value: visited }).pipe(Command.asNoop));
  },
  onPropsChange: ({ place }, previous) =>
    samePlace(place, previous.place) ? undefined : ShellMessage.Moved({ place }),
  update: {
    ChangedLiveness: ($, { live }) => {
      if (!isCut(live)) return $.evolve({ live, noticed: false });
      return isCut($.model.live) ? $.evolve({ live }) : $.evolve({ live }).run(WaitLiveness.make());
    },
    WaitedLiveness: ($) => $.evolve({ noticed: isCut($.model.live) }),
    Moved: ($, { place }) => {
      const { shown, lastOrg } = $.model;
      const route = routeOf(place);
      const visited = orgOf(route);
      const waits = !place.deserted && isHeld(shown, place, $.reads.viewport.shell);
      const next = $.evolve({
        jump: (jump) => jump && place.path === shown.path,
        // Settings that someone leaves stay folded for as long as they show.
        away: (away) => away && inSettings(routeOf(shown)),
        lastOrg: visited ?? lastOrg,
        ready: { heading: false, rest: rehearsed(route, $.reads.viewport.shell) === null },
        ...(waits ? {} : { shown: place, shownOrg: visited ?? lastOrg }),
      });
      // The remembered organisation belongs to the person signed in, not to the one they view as.
      return visited === null || visited === lastOrg || $.props.me.viewing !== null
        ? next
        : next.run(KeepChoice.make({ key: LAST_ORG, value: visited }).pipe(Command.asNoop));
    },
    Readied: ($, { place, part }) => {
      const { shown, lastOrg } = $.model;
      if (samePlace(place, shown) || !samePlace(place, $.props.place)) return $.model;
      const ready = { ...$.model.ready, ...part };
      if (!ready.heading || !ready.rest) return $.evolve({ ready });
      const next = $.evolve({ shown: place, shownOrg: lastOrg });
      const move = moveBetween(shown, place);
      return $.reads.viewport.shell === "phone" && !place.animated && move !== "across"
        ? next.viewTransition([move])
        : next;
    },
    ReadLastOrg: ($, { value }) => {
      const org = isOrgId(value) ? value : null;
      return $.evolve({ lastOrg: (last) => last ?? org, shownOrg: (last) => last ?? org });
    },
    ReadRail: ($, { value }) => $.evolve({ rail: (rail) => rail ?? value !== "off" }),
    ToggledSidebar: ($) => {
      if (inSettings(routeOf($.model.shown))) return $.evolve({ away: (away) => !away });
      const rail = $.model.rail === false;
      return $.evolve({ rail }).run(
        KeepChoice.make({ key: RAIL, value: rail ? "on" : "off" }).pipe(Command.asNoop),
      );
    },
    ChangedPalette: ($, { open }) => $.evolve({ palette: open }),
    ChangedJump: ($, { open }) => $.evolve({ jump: open }),
    JumpedToPalette: ($) => $.evolve({ jump: false, palette: true }),
    PressedSkip: ($) => $.run(FocusMain.make().pipe(Command.asNoop)),
  },
  subscriptions: ({ model, props: { place, me }, queries }) => {
    const route = routeOf(place);
    const project = retainedQueryValue(queries.project)?.project ?? null;
    const orgId = orgOfPlace(route, me, project, model.lastOrg);
    const enters =
      inSettings(route) &&
      (!inSettings(routeOf(model.shown)) || orgId !== shownOrgOf(model, me, project));
    return [follow, arrive(model.shown, place, enters ? settingsGroups(me, orgId) : [])];
  },
  view: (h, model) => {
    const { place, me, mac } = h.props;
    const { live, noticed, away } = model;
    const { queries } = h;
    const { shell } = h.reads.viewport;
    const phone = shell === "phone";
    const route = routeOf(place);
    const { shown } = model;
    const shownRoute = routeOf(shown);
    const leaving = !samePlace(shown, place);
    /** The sidebar changes together with the screen beside it. */
    const settings = inSettings(shownRoute);
    const open = settings ? !away : (model.rail ?? true);

    const { organisations } = me;
    const waiting = model.lastOrg === undefined;
    const project = retainedQueryValue(queries.project)?.project ?? null;
    const orgId = orgOfPlace(route, me, project, model.lastOrg);
    const shownOrgId = shownOrgOf(model, me, project);
    /** Another organisation's sidebar comes with its screen. */
    const beside =
      orgId === shownOrgId ? { orgId, route } : { orgId: shownOrgId, route: shownRoute };

    const crumbs = crumbsOf(shownRoute, me, namesOf(shownRoute, queries));
    const within = isWithinOrg(shownRoute)
      ? (organisations.find(({ id }) => id === shownOrgId) ?? null)
      : null;

    const status = statusOf(live, queries.identity);

    const screen = h.div
      .class("flex min-w-0 flex-1 flex-col")
      .attrs({
        "data-screen": "",
        "aria-busy": leaving ? "true" : undefined,
        inert: screenIn(place) === screenIn(shown) ? undefined : "",
      })
      .children(
        screenOf(h, {
          route: shownRoute,
          headed: route,
          path: shown.path + shown.search,
          me,
          orgId: shownOrgId,
          waiting,
          shell,
          status,
        }),
      );

    const frame = { path: place.path + place.search, me, orgId, waiting, shell, status };

    return Toaster(h, [
      ShellDialogs(h, {
        key: "dialogs",
        view: ({ asked }) =>
          h.div
            .class(
              "group/sidebar-wrapper flex w-full has-data-[variant=inset]:bg-sidebar visible-frame min-h-0 overflow-hidden phone:bg-background phone:px-safe",
            )
            .attrs({
              "data-slot": "sidebar-wrapper",
              "data-connection": isCut(live) && live.answers !== true ? "cut" : "live",
            })
            .style({ "--sidebar-width": "16rem", "--sidebar-width-icon": "3rem" })
            .children(
              SkipLink(h),
              Announcer(h, { key: "announcer" }),
              phone
                ? null
                : DesktopKeys(h, {
                    key: "desktop-keys",
                    onEmit: { ToggledSidebar: () => ShellMessage.ToggledSidebar() },
                  }),
              phone
                ? null
                : Sidebar(h, {
                    // What one organisation's sidebar read is not for the next one's links.
                    key: `sidebar:${beside.orgId ?? ""}`,
                    props: { me, ...beside, settings, open, status },
                  }),
              h.div
                .key("inset")
                .class(
                  "relative z-10 flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-background desk:peer-data-[variant=inset]:m-2 desk:peer-data-[variant=inset]:ml-0 desk:peer-data-[variant=inset]:rounded-xl desk:peer-data-[variant=inset]:shadow-sm desk:peer-data-[variant=inset]:ring-1 desk:peer-data-[variant=inset]:ring-foreground/6 desk:peer-data-[variant=inset]:peer-data-[collapsible=offcanvas]:ml-2",
                )
                .attr("data-slot", "sidebar-inset")
                .onMount(EscapeLayers({}))
                .children(
                  me.viewing === null ? null : ViewAsBanner(h, { key: "view-as" }),
                  showsAlerts(me) && (orgId !== null || !waiting)
                    ? AlertBanner(h, { key: "alert-banner", props: { orgId } })
                    : null,
                  phone
                    ? noticed
                      ? h.div
                          .key("live-notice")
                          .class("flex shrink-0 flex-col tight:hidden")
                          .children(LivePill(h, live))
                      : null
                    : TopBar(h, {
                        label: labelOf(shownRoute),
                        crumbs,
                        within,
                        orgId,
                        open,
                        mac,
                        live,
                        onToggleSidebar: ShellMessage.ToggledSidebar(),
                        onSearch: ShellMessage.ChangedPalette({ open: true }),
                      }),
                  h.main
                    .key("main")
                    .id("main")
                    .class("relative flex min-h-0 flex-1 flex-col outline-none")
                    .attr("tabindex", "-1")
                    .children(
                      leaving
                        ? h.div.key("going").attrs({ "data-going": "", "aria-hidden": "true" })
                        : null,
                      h.span
                        .key("arriving")
                        .class("sr-only")
                        .attrs({ role: "status", "data-slot": "arriving" })
                        .children("Loading…"),
                      ScrollArea(h, {
                        key: "screen",
                        view: ({ root, viewport, content, scrollbar }) =>
                          root(
                            h.div
                              .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden")
                              .attr("data-slot", "scroll-area"),
                          ).children(
                            viewport(
                              h.div
                                .class(
                                  "isolate flex min-h-0 flex-1 flex-col overflow-x-hidden! overflow-y-auto! focus-ring-inset phone:[scrollbar-width:auto]!",
                                )
                                .attr("data-slot", "scroll-area-viewport")
                                .onMount(FollowPlaces(shown)),
                            ).children(
                              content(
                                h.div.class("flex min-h-full min-w-0! shrink-0 flex-col"),
                              ).children(screen),
                            ),
                            scrollbar({
                              element: h.div.class("page-scrollbar").attr("data-slot", "scrollbar"),
                              thumb: h.div.attr("data-slot", "scrollbar-thumb"),
                            }),
                          ),
                      }),
                      UnsavedPill(h, { key: "unsaved", props: { phone } }),
                    ),
                  phone
                    ? Dock(h, {
                        route,
                        orgId,
                        waiting,
                        update: status.update !== null,
                        onJump: ShellMessage.ChangedJump({ open: true }),
                      })
                    : null,
                ),
              samePlace(shown, place)
                ? null
                : Rehearsal(h, {
                    key: `rehearsal:${place.entry}:${frame.path}`,
                    frame: { ...frame, route, headed: route },
                    onWhole: ShellMessage.Readied({ place, part: { rest: true } }),
                  }),
              orgId === null
                ? null
                : ServerJump(h, {
                    key: `jump:${orgId}`,
                    props: {
                      open: model.jump || asked?._tag === "SwitchServer",
                      orgId,
                      route,
                    },
                    onEmit: {
                      Closed: () => ShellMessage.ChangedJump({ open: false }),
                      SearchedAll: () => ShellMessage.JumpedToPalette(),
                    },
                  }),
              orgId === null
                ? null
                : WorkspaceSheet(h, {
                    key: `workspace:${orgId}`,
                    props: {
                      open: asked?._tag === "SwitchWorkspace",
                      orgId,
                      projectId: route._tag === "Project" ? route.projectId : null,
                    },
                  }),
              PanelPalette(h, {
                key: "palette",
                props: { open: model.palette, me, orgId },
                onEmit: { RequestedOpen: ({ open }) => ShellMessage.ChangedPalette({ open }) },
              }),
              AskedDialogs(h, {
                key: "asked",
                fallback: (result) =>
                  isAskedHere(asked) ? h.div.attr("hidden", "") : LazyPending(h, result, true),
              }),
            ),
      }),
    ]);
  },
  head: ({ model, props, queries }) => {
    const route = routeOf(model.shown);
    return [
      Head.title(titleOf(route, props.me, crumbsOf(route, props.me, namesOf(route, queries)))),
    ];
  },
});

export const Shell = ShellNoDeps.pipe(
  Component.provide([
    backupsOpsAlertsHistoryLayer,
    projectsRecipesLayer,
    Layer.mergeAll(
      PowerUnit.layerLasting,
      RenameUnit.layerLasting,
      DeleteUnit.layerLasting,
      LeaveServer.layer,
      ListVolumes.layerLive,
      GetUnitSource.layer,
      DeployUnit.layerLasting,
      FileTransfers.layer,
    ).pipe(Layer.provide(ServerClient.layer)),
    Layer.mergeAll(
      CheckAccess.layerLive,
      GetOrganisation.layerLive,
      GetNodeIdentity.layerLive,
      GetProject.layerLive,
      GetRecipe.layerLive,
      ResolveLink.layerShared,
      GetSystemUpdate.layer,
      ListTokens.layer,
      UpdatePin.layer,
      GoTo.layer,
      ExpandAddress.layer,
      LeaveSettings.layer,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
    // A screen takes over what its rehearsal still reads, which ends with the last to provide it.
    Layer.mergeAll(ConsoleFeed.layer, UnitMetrics.layer, ListUnitRuns.layerLive),
    QueriesLive,
  ]),
);
