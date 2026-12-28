import type { Ids, SessionEndpoints } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component } from "effect/ui";
import { Html } from "effect/ui/html";

import { Fleet } from "../fleet/Fleet.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { pathOf, nodeTabFor, paths, Route, standing } from "../navigation/routes.ts";
import { LazyPending } from "../ui/LazyPending.ts";
import { Gone } from "../ui/NotFound.ts";
import { Page, ScreenHeader } from "../ui/Page.ts";
import type { ShellKind } from "../ui/Viewport.ts";
import { SettingsHub } from "./SettingsHub.ts";
import { settingsEntry } from "./settingsPages.ts";
import type { ShellStatus } from "./shellStatus.ts";
import { ShortLinkScreen } from "./ShortLinkScreen.ts";

const AcceptInviteScreen = Component.lazy("AcceptInviteScreen", () =>
  import("../account/AcceptInviteScreen.ts").then((module) => module.AcceptInviteScreen),
);
const AccountSettingsScreen = Component.lazy("AccountSettingsScreen", () =>
  import("../account/AccountSettingsScreen.ts").then((module) => module.AccountSettingsScreen),
);
const AgentPairingScreen = Component.lazy("AgentPairingScreen", () =>
  import("../account/AgentPairingScreen.ts").then((module) => module.AgentPairingScreen),
);
const AgentTokenScreen = Component.lazy("AgentTokenScreen", () =>
  import("../account/AgentTokenScreen.ts").then((module) => module.AgentTokenScreen),
);
const AlertsCenterScreen = Component.lazy("AlertsCenterScreen", () =>
  import("../alerts/AlertsCenterScreen.ts").then((module) => module.AlertsCenterScreen),
);
const AuditHistoryScreen = Component.lazy("AuditHistoryScreen", () =>
  import("../history/AuditHistoryScreen.ts").then((module) => module.AuditHistoryScreen),
);
const BackupsScreen = Component.lazy("BackupsScreen", () =>
  import("../backups/BackupsScreen.ts").then((module) => module.BackupsScreen),
);
const CreateServerScreen = Component.lazy("CreateServerScreen", () =>
  import("../projects/CreateServerScreen.ts").then((module) => module.CreateServerScreen),
);
const NodeAlreadySetUpScreen = Component.lazy("NodeAlreadySetUpScreen", () =>
  import("../account/NodeSetupScreen.ts").then((module) => module.NodeAlreadySetUpScreen),
);
const NodeScreen = Component.lazy("NodeScreen", () =>
  import("../node/NodeScreen.ts").then((module) => module.NodeScreen),
);
const OperationsFeedScreen = Component.lazy("OperationsFeedScreen", () =>
  import("../operations/OperationsFeedScreen.ts").then((module) => module.OperationsFeedScreen),
);
const OrganisationsScreen = Component.lazy("OrganisationsScreen", () =>
  import("../org/OrganisationsScreen.ts").then((module) => module.OrganisationsScreen),
);
const OrgScreen = Component.lazy("OrgScreen", () =>
  import("../org/OrgScreen.ts").then((module) => module.OrgScreen),
);
const projectModule = () => import("../projects/ProjectOverviewScreen.ts");
const ProjectOverviewScreen = Component.lazy("ProjectOverviewScreen", () =>
  projectModule().then((module) => module.ProjectOverviewScreen),
);
const RecipeCatalogScreen = Component.lazy("RecipeCatalogScreen", () =>
  import("../recipes/RecipeCatalogScreen.ts").then((module) => module.RecipeCatalogScreen),
);
const RecipeDetailScreen = Component.lazy("RecipeDetailScreen", () =>
  import("../recipes/RecipeDetailScreen.ts").then((module) => module.RecipeDetailScreen),
);
const RecipeEditorScreen = Component.lazy("RecipeEditorScreen", () =>
  import("../recipes/RecipeEditorScreen.ts").then((module) => module.RecipeEditorScreen),
);
const serverModule = () => import("../server/ServerScreen.ts");
const ServerScreen = Component.lazy("ServerScreen", () =>
  serverModule().then((module) => module.ServerScreen),
);

const FEEDS = {
  history: AuditHistoryScreen,
  operations: OperationsFeedScreen,
  alerts: AlertsCenterScreen,
  backups: BackupsScreen,
} as const;

const SCREENS: { readonly [Tag in Route["_tag"]]?: Component.Lazy.Any } = {
  Project: ProjectOverviewScreen,
  NewServer: CreateServerScreen,
  Server: ServerScreen,
  Organisation: OrgScreen,
  Organisations: OrganisationsScreen,
  Account: AccountSettingsScreen,
  AgentToken: AgentTokenScreen,
  AgentPairing: AgentPairingScreen,
  Node: NodeScreen,
  Recipes: RecipeCatalogScreen,
  NewRecipe: RecipeEditorScreen,
  Recipe: RecipeDetailScreen,
  NodeSetup: NodeAlreadySetUpScreen,
  AcceptInvite: AcceptInviteScreen,
};

const loadSection = (route: Route) => {
  if (route._tag === "Project")
    return projectModule().then((module) => module.preloadProjectSection(route.tab));
  if (route._tag === "Server")
    return serverModule().then((module) => module.preloadServerSection(route.tab));
  return Promise.resolve();
};

/** Loads a route's screen, then its section. A failed load ends too: `LazyPending` shows it, and recovers. */
export const loadScreen = (route: Route) => {
  const lazy = route._tag === "Feed" ? FEEDS[route.feed] : SCREENS[route._tag];
  const screen = lazy?.preload() ?? Promise.resolve();
  const section = screen.then(() => loadSection(route)).catch(() => {});
  return { screen, section };
};

/** The desktop lists settings in its sidebar, so there `/settings` gives way to the first of them. */
const FirstSetting = Html.component({
  name: "FirstSetting",
  props: Schema.Struct({ to: Schema.String }),
  model: Schema.Struct({}),
  message: Schema.Never,
})
  .make({
    init: ($) =>
      $.set({}).run(OpenPath.make({ to: $.props.to, replace: true }).pipe(Command.asNoop)),
    update: ($) => $.model,
    view: (h) => h.div,
  })
  .pipe(Component.provide(OpenPath.layer));

export interface Frame {
  readonly route: Route;
  /** Where the address points, which is ahead of `route` while that loads. */
  readonly headed: Route;
  readonly path: string;
  readonly me: typeof SessionEndpoints.MeSnapshot.Type;
  readonly orgId: Ids.OrgId | null;
  /** The organisations are still loading. */
  readonly waiting: boolean;
  readonly shell: ShellKind;
  readonly status: ShellStatus;
}

export const screenOf = <M>(h: Html.H<M>, frame: Frame) => {
  const { route, headed, path, me, orgId, waiting, shell, status } = frame;
  const up = standing(route).parent;
  const fallback = (result: Component.Lazy.Result) =>
    Page(h, {
      shell,
      title: undefined,
      ...(up === null ? {} : { up }),
      children: [LazyPending(h, result)],
    });
  const missing = () =>
    h.div
      .class("contents")
      .children(
        shell === "phone" ? ScreenHeader(h, { title: "Not found" }) : null,
        Gone(h, { what: "Page", back: { to: paths.home(orgId), label: "Go home" } }),
      );
  return Route.match(route, {
    Fleet: () => Fleet(h, { key: `fleet:${orgId ?? ""}`, props: { orgId, waiting, me } }),
    Feed: ({ orgId: of, feed, search }) => {
      const props = { scope: `org:${of}` } as const;
      const key = `${feed}:${of}`;
      if (feed === "operations") return OperationsFeedScreen(h, { key, props, fallback });
      if (feed === "alerts") return AlertsCenterScreen(h, { key, props, fallback });
      if (feed === "backups") return BackupsScreen(h, { key, props: { search }, fallback });
      return AuditHistoryScreen(h, { key, props, fallback });
    },
    Project: ({ projectId, tab }) =>
      ProjectOverviewScreen(h, {
        key: `project:${projectId}`,
        props: {
          projectId,
          tab,
          marked: headed._tag === "Project" && headed.projectId === projectId ? headed.tab : tab,
        },
        fallback,
      }),
    NewServer: ({ projectId, origin }) =>
      CreateServerScreen(h, {
        key: `new-server:${projectId}`,
        props: { projectId, origin },
        fallback,
      }),
    Server: ({ unitId, tab, search }) =>
      ServerScreen(h, {
        key: `server:${unitId}`,
        props: {
          unitId,
          tab,
          search,
          marked: headed._tag === "Server" && headed.unitId === unitId ? headed.tab : tab,
        },
        fallback,
      }),
    Organisation: ({ orgId: of, tab, roleId }) =>
      OrgScreen(h, { key: `org:${of}`, props: { orgId: of, tab, roleId }, fallback }),
    Organisations: () =>
      OrganisationsScreen(h, { key: "organisations", props: { current: orgId }, fallback }),
    Settings: () => {
      if (shell === "phone")
        return SettingsHub(h, { key: "settings", props: { me, orgId, status } });
      return waiting
        ? fallback(AsyncResult.initial(true))
        : FirstSetting(h, { key: "first-setting", props: { to: settingsEntry(me, orgId) } });
    },
    Account: () => AccountSettingsScreen(h, { key: "account", props: { me }, fallback }),
    AgentToken: ({ tokenId }) =>
      AgentTokenScreen(h, { key: `token:${tokenId}`, props: { tokenId }, fallback }),
    AgentPairing: () => AgentPairingScreen(h, { key: "pairing", fallback }),
    Node: ({ tab, roleId }) => {
      const shown = nodeTabFor(me, tab);
      return shown === null
        ? missing()
        : NodeScreen(h, { key: "node", props: { me, tab: shown, roleId }, fallback });
    },
    Recipes: () => RecipeCatalogScreen(h, { key: "recipes", props: { orgId }, fallback }),
    NewRecipe: ({ origin }) =>
      RecipeEditorScreen(h, { key: "new-recipe", props: { origin }, fallback }),
    Recipe: ({ recipeId, tab, revisionId }) =>
      RecipeDetailScreen(h, {
        key: `recipe:${recipeId}`,
        props: { orgId, recipeId, tab, revisionId },
        fallback,
      }),
    NodeSetup: () => NodeAlreadySetUpScreen(h, { key: "setup", fallback }),
    AcceptInvite: () =>
      AcceptInviteScreen(h, { key: "invite", props: { signedIn: true }, fallback }),
    ShortLink: ({ kind, code, rest }) =>
      ShortLinkScreen(h, {
        key: `link:${kind}:${code}`,
        props: { source: pathOf(path), kind, code, rest },
      }),
    NotFound: missing,
  });
};
