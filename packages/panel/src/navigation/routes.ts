import { type Access, Ids, IdSuffix, type Permissions } from "@alloco/contract";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";

const { LINK_PATTERN, SUFFIX_PATTERN, linkCodeOf } = IdSuffix;

export const ServerTab = Schema.Literals([
  "overview",
  "console",
  "files",
  "backups",
  "variables",
  "volumes",
  "settings",
  "network",
  "access",
  "history",
]);
export type ServerTab = typeof ServerTab.Type;

export const ProjectTab = Schema.Literals([
  "servers",
  "builds",
  "volumes",
  "variables",
  "network",
  "access",
  "history",
]);
export type ProjectTab = typeof ProjectTab.Type;

export const NodeTab = Schema.Literals(["health", "people", "roles", "system", "logs", "history"]);
export type NodeTab = typeof NodeTab.Type;

export const NODE_TAB_LABELS = {
  health: "Health & gateway",
  people: "People",
  roles: "Roles",
  system: "System",
  logs: "Logs",
  history: "Activity",
} as const satisfies Readonly<Record<NodeTab, string>>;

const NODE_TAB_NEEDS = {
  health: "node.read",
  people: "members.read",
  roles: "members.read",
  system: "node.read",
  logs: "node.read",
  history: "node.read",
} as const satisfies Readonly<Record<NodeTab, Permissions.PermissionId>>;

type OnNode = Pick<typeof Access.Me.Type, "node">;

export const nodeTabsOf = (me: OnNode): ReadonlyArray<NodeTab> =>
  NodeTab.literals.filter((tab) => me.node.includes(NODE_TAB_NEEDS[tab]));

export const nodeTabFor = (me: OnNode, tab: NodeTab): NodeTab | null => {
  const tabs = nodeTabsOf(me);
  return tabs.includes(tab) ? tab : (tabs[0] ?? null);
};

export const OrgTab = Schema.Literals([
  "settings",
  "members",
  "roles",
  "budget",
  "integrations",
  "shared",
]);
export type OrgTab = typeof OrgTab.Type;

export const ORG_TAB_LABELS = {
  settings: "General",
  members: "Members",
  roles: "Roles",
  budget: "Budget",
  integrations: "Integrations",
  shared: "Shared servers",
} as const satisfies Readonly<Record<OrgTab, string>>;

const FeedKind = Schema.Literals(["history", "operations", "alerts", "backups"]);
type FeedKind = typeof FeedKind.Type;

export const RecipeTab = Schema.Literals(["recipe", "revisions"]);
type RecipeTab = typeof RecipeTab.Type;

export const ServerOrigin = UiSchema.TaggedEnum({
  Blank: {},
  Recipe: { recipeId: Ids.RecipeId },
  Build: { buildId: Ids.BuildId },
});
type ServerOrigin = typeof ServerOrigin.Type;

export const RecipeOrigin = UiSchema.TaggedEnum({
  Blank: {},
  Copy: { recipeId: Ids.RecipeId },
  Server: { unitId: Ids.UnitId },
});
type RecipeOrigin = typeof RecipeOrigin.Type;

export const LinkKind = Schema.Literals(["org", "project", "unit"]);
type LinkKind = typeof LinkKind.Type;

export const Route = UiSchema.TaggedEnum({
  Fleet: { orgId: Schema.NullOr(Ids.OrgId) },
  Feed: { orgId: Ids.OrgId, feed: FeedKind, search: Schema.String },
  Project: { orgId: Schema.NullOr(Ids.OrgId), projectId: Ids.ProjectId, tab: ProjectTab },
  NewServer: {
    orgId: Schema.NullOr(Ids.OrgId),
    projectId: Ids.ProjectId,
    origin: ServerOrigin,
  },
  Server: {
    orgId: Schema.NullOr(Ids.OrgId),
    unitId: Ids.UnitId,
    tab: ServerTab,
    search: Schema.String,
  },
  Organisation: { orgId: Ids.OrgId, tab: OrgTab, roleId: Schema.NullOr(Ids.RoleId) },
  Organisations: {},
  Settings: {},
  Account: {},
  AgentToken: { tokenId: Ids.TokenId },
  AgentPairing: {},
  Node: { tab: NodeTab, roleId: Schema.NullOr(Ids.RoleId) },
  Recipes: {},
  NewRecipe: { origin: RecipeOrigin },
  Recipe: {
    recipeId: Ids.RecipeId,
    tab: RecipeTab,
    revisionId: Schema.NullOr(Ids.RecipeRevisionId),
  },
  NodeSetup: {},
  AcceptInvite: {},
  ShortLink: { kind: LinkKind, code: Schema.String, rest: Schema.String },
  NotFound: {},
});
export type Route = typeof Route.Type;

const orgIdOf = Schema.decodeUnknownOption(Ids.OrgId);
const projectIdOf = Schema.decodeUnknownOption(Ids.ProjectId);
const unitIdOf = Schema.decodeUnknownOption(Ids.UnitId);
const roleIdOf = Schema.decodeUnknownOption(Ids.RoleId);
const tokenIdOf = Schema.decodeUnknownOption(Ids.TokenId);
const volumeIdOf = Schema.decodeUnknownOption(Ids.VolumeId);
const recipeIdOf = Schema.decodeUnknownOption(Ids.RecipeId);
const revisionIdOf = Schema.decodeUnknownOption(Ids.RecipeRevisionId);
const buildIdOf = Schema.decodeUnknownOption(Ids.BuildId);
const isServerTab = Schema.is(ServerTab);
const projectTabOf = Schema.decodeUnknownOption(ProjectTab);
const nodeTabOf = Schema.decodeUnknownOption(NodeTab);
const orgTabOf = Schema.decodeUnknownOption(OrgTab);
const feedOf = Schema.decodeUnknownOption(FeedKind);

type Segments = ReadonlyArray<string>;
type Parsed = Option.Option<Route>;

const serverOriginOf = (query: URLSearchParams): ServerOrigin =>
  Option.getOrElse(
    Option.orElse(
      Option.map(recipeIdOf(query.get("recipe")), (recipeId) => ServerOrigin.Recipe({ recipeId })),
      () => Option.map(buildIdOf(query.get("build")), (buildId) => ServerOrigin.Build({ buildId })),
    ),
    () => ServerOrigin.Blank(),
  );

const recipeOriginOf = (query: URLSearchParams): RecipeOrigin =>
  Option.getOrElse(
    Option.orElse(
      Option.map(unitIdOf(query.get("from")), (unitId) => RecipeOrigin.Server({ unitId })),
      () =>
        Option.map(recipeIdOf(query.get("copy")), (recipeId) => RecipeOrigin.Copy({ recipeId })),
    ),
    () => RecipeOrigin.Blank(),
  );

const parseProject = (
  orgId: Ids.OrgId | null,
  [id, tab = "servers", ...rest]: Segments,
  query: URLSearchParams,
): Parsed => {
  if (rest.length > 0) return Option.none();
  return Option.flatMap(projectIdOf(id), (projectId): Parsed =>
    tab === "new"
      ? Option.some(Route.NewServer({ orgId, projectId, origin: serverOriginOf(query) }))
      : Option.map(projectTabOf(tab), (known) => Route.Project({ orgId, projectId, tab: known })),
  );
};

const parseServer = (
  orgId: Ids.OrgId | null,
  [id, tab, ...rest]: Segments,
  query: URLSearchParams,
): Parsed =>
  rest.length > 0
    ? Option.none()
    : Option.map(unitIdOf(id), (unitId) =>
        Route.Server({
          orgId,
          unitId,
          tab: isServerTab(tab) ? tab : "overview",
          search: query.toString(),
        }),
      );

const parseOrganisation = (
  orgId: Ids.OrgId,
  [section, role, ...rest]: Segments,
  query: URLSearchParams,
): Parsed => {
  if (role === undefined)
    return Option.orElse(
      Option.map(feedOf(section), (feed): Route =>
        Route.Feed({ orgId, feed, search: query.toString() }),
      ),
      () =>
        Option.map(orgTabOf(section), (tab) => Route.Organisation({ orgId, tab, roleId: null })),
    );
  return rest.length === 0 && (section === "members" || section === "roles")
    ? Option.map(roleIdOf(role), (roleId) => Route.Organisation({ orgId, tab: section, roleId }))
    : Option.none();
};

const parseInOrganisation = ([org, section, ...rest]: Segments, query: URLSearchParams): Parsed =>
  Option.flatMap(orgIdOf(org), (orgId) => {
    if (section === undefined) return Option.some(Route.Fleet({ orgId }));
    if (section === "projects")
      return rest.length === 0
        ? Option.some(Route.Fleet({ orgId }))
        : parseProject(orgId, rest, query);
    if (section === "servers") return parseServer(orgId, rest, query);
    return parseOrganisation(orgId, [section, ...rest], query);
  });

const parseRecipe = ([id, ...rest]: Segments, query: URLSearchParams): Parsed => {
  if (rest.length > 0) return Option.none();
  if (id === undefined) return Option.some(Route.Recipes());
  if (id === "new") return Option.some(Route.NewRecipe({ origin: recipeOriginOf(query) }));
  const revisions = query.get("tab") === "revisions";
  return Option.map(recipeIdOf(id), (recipeId) =>
    Route.Recipe({
      recipeId,
      tab: revisions ? "revisions" : "recipe",
      revisionId: revisions ? Option.getOrNull(revisionIdOf(query.get("revision"))) : null,
    }),
  );
};

const parseNode = ([section = "health", ...rest]: Segments, query: URLSearchParams): Parsed => {
  if (section === "recipes") return parseRecipe(rest, query);
  const [role, ...more] = rest;
  if (role === undefined)
    return Option.map(nodeTabOf(section), (tab) => Route.Node({ tab, roleId: null }));
  return section === "roles" && more.length === 0
    ? Option.map(roleIdOf(role), (roleId) => Route.Node({ tab: "roles", roleId }))
    : Option.none();
};

const parseAccount = ([section, id, ...rest]: Segments): Parsed => {
  if (section === undefined) return Option.some(Route.Account());
  if (section === "connect" && id === undefined) return Option.some(Route.AgentPairing());
  return section === "tokens" && rest.length === 0
    ? Option.map(tokenIdOf(id), (tokenId) => Route.AgentToken({ tokenId }))
    : Option.none();
};

const alone = (route: Route) => (rest: Segments) =>
  rest.length === 0 ? Option.some(route) : Option.none();

const PAGES: Readonly<Record<string, (rest: Segments, query: URLSearchParams) => Parsed>> = {
  o: parseInOrganisation,
  projects: (rest, query) => parseProject(null, rest, query),
  servers: (rest, query) => parseServer(null, rest, query),
  orgs: alone(Route.Organisations()),
  settings: alone(Route.Settings()),
  account: parseAccount,
  node: parseNode,
  recipes: alone(Route.Recipes()),
  bootstrap: alone(Route.NodeSetup()),
  invite: alone(Route.AcceptInvite()),
};

const SHORT = new RegExp(`^/(o|projects|servers)/(${LINK_PATTERN})(?=/|$)`, "u");
const KINDS: Readonly<Record<string, LinkKind>> = {
  o: "org",
  projects: "project",
  servers: "unit",
};

const parseShort = (path: string): Parsed => {
  const [prefix, section = "", code] = SHORT.exec(path) ?? [];
  const kind = KINDS[section];
  return prefix === undefined || code === undefined || kind === undefined
    ? Option.none()
    : Option.some(Route.ShortLink({ kind, code, rest: path.slice(prefix.length) }));
};

export const pathOf = (location: string) => {
  const query = location.indexOf("?");
  return query === -1 ? location : location.slice(0, query);
};

export const searchOf = (location: string) => {
  const query = location.indexOf("?");
  return query === -1 ? "" : location.slice(query);
};

const decodeSegments = Option.liftThrowable((path: string) =>
  Str.split(path, "/").filter(Str.isNonEmpty).map(decodeURIComponent),
);

export const parseRoute = (location: string): Route => {
  const path = pathOf(location);
  return Option.getOrElse(
    Option.orElse(
      Option.flatMap(decodeSegments(path), ([page, ...rest]) =>
        page === undefined
          ? Option.some(Route.Fleet({ orgId: null }))
          : Option.flatMap(Option.fromUndefinedOr(PAGES[page]), (parse) =>
              parse(rest, new URLSearchParams(searchOf(location))),
            ),
      ),
      () => parseShort(path),
    ),
    () => Route.NotFound(),
  );
};

interface RestoreTarget {
  readonly volumeId: Ids.VolumeId;
  readonly projectId: Ids.ProjectId;
}

/** The volume that whoever opened the backups wants to restore into. */
export const restoreTargetOf = (search: string): RestoreTarget | null => {
  const query = new URLSearchParams(search);
  return Option.getOrNull(
    Option.all({
      volumeId: volumeIdOf(query.get("into")),
      projectId: projectIdOf(query.get("project")),
    }),
  );
};

const within = (orgId: Ids.OrgId | null) => (orgId === null ? "" : `/o/${orgId}`);
const section = (name: string, home: string) => (name === home ? "" : `/${name}`);

export const paths = {
  fleet: "/",
  home: (orgId: Ids.OrgId | null) => (orgId === null ? "/" : `/o/${orgId}`),
  feed: (orgId: Ids.OrgId, feed: FeedKind = "history") => `/o/${orgId}/${feed}`,
  project: (
    projectId: Ids.ProjectId,
    tab: ProjectTab = "servers",
    orgId: Ids.OrgId | null = null,
  ) => `${within(orgId)}/projects/${projectId}${section(tab, "servers")}`,
  newServer: (
    projectId: Ids.ProjectId,
    origin: ServerOrigin = ServerOrigin.Blank(),
    orgId: Ids.OrgId | null = null,
  ) =>
    `${within(orgId)}/projects/${projectId}/new${ServerOrigin.match(origin, {
      Blank: () => "",
      Recipe: ({ recipeId }) => `?recipe=${recipeId}`,
      Build: ({ buildId }) => `?build=${buildId}`,
    })}`,
  server: (unitId: Ids.UnitId, tab: ServerTab = "overview", orgId: Ids.OrgId | null = null) =>
    `${within(orgId)}/servers/${unitId}${section(tab, "overview")}`,
  restoreInto: (
    { volumeId, projectId, unitId }: RestoreTarget & { readonly unitId?: Ids.UnitId | undefined },
    orgId: Ids.OrgId,
  ) => {
    const backups =
      unitId === undefined ? `/o/${orgId}/backups` : `/o/${orgId}/servers/${unitId}/backups`;
    return `${backups}?project=${projectId}&into=${volumeId}`;
  },
  organisation: (orgId: Ids.OrgId, tab: OrgTab = "settings", roleId: Ids.RoleId | null = null) =>
    `/o/${orgId}/${tab}${roleId === null ? "" : `/${roleId}`}`,
  organisations: "/orgs",
  settings: "/settings",
  account: "/account",
  token: (tokenId: Ids.TokenId) => `/account/tokens/${tokenId}`,
  pairing: "/account/connect",
  node: (tab: NodeTab = "health", roleId: Ids.RoleId | null = null) =>
    roleId === null ? `/node${section(tab, "health")}` : `/node/${tab}/${roleId}`,
  recipes: "/recipes",
  recipe: (recipeId: Ids.RecipeId, tab: RecipeTab = "recipe") =>
    `/node/recipes/${recipeId}${tab === "recipe" ? "" : "?tab=revisions"}`,
  revision: (recipeId: Ids.RecipeId, revisionId: Ids.RecipeRevisionId) =>
    `/node/recipes/${recipeId}?tab=revisions&revision=${revisionId}`,
  newRecipe: (origin: RecipeOrigin = RecipeOrigin.Blank()) =>
    `/node/recipes/new${RecipeOrigin.match(origin, {
      Blank: () => "",
      Copy: ({ recipeId }) => `?copy=${recipeId}`,
      Server: ({ unitId }) => `?from=${unitId}`,
    })}`,
  setup: "/bootstrap",
  invite: "/invite",
} as const;

const LONG = new RegExp(
  `^(?:/o/org_${SUFFIX_PATTERN})?/(?:(servers)/unt|(projects)/prj)_(${SUFFIX_PATTERN})(?=[/?#]|$)|^/o/org_(${SUFFIX_PATTERN})(?=[/?#]|$)`,
  "u",
);

export const panelHref = (to: string) => {
  const [prefix, servers, projects, , org] = LONG.exec(to) ?? [];
  if (prefix === undefined) return to;
  const id = prefix.slice(prefix.lastIndexOf("/") + 1);
  const kind = org !== undefined ? "o" : (servers ?? projects ?? "");
  return `/${kind}/${linkCodeOf(id)}${to.slice(prefix.length)}`;
};

export const expandLink = (
  { kind, rest }: Pick<Extract<Route, { readonly _tag: "ShortLink" }>, "kind" | "rest">,
  target: { readonly id: string; readonly organisationId: Ids.OrgId },
) => {
  const home = paths.home(target.organisationId);
  if (kind === "org") return home + rest;
  return `${home}/${kind === "unit" ? "servers" : "projects"}/${target.id}${rest}`;
};

export const screenKey = (route: Route): string =>
  Route.match(route, {
    Fleet: ({ orgId }) => `fleet:${orgId ?? ""}`,
    Feed: ({ orgId, feed }) => `feed:${orgId}:${feed}`,
    Project: ({ projectId }) => `project:${projectId}`,
    NewServer: ({ projectId }) => `new-server:${projectId}`,
    Server: ({ unitId }) => `server:${unitId}`,
    Organisation: ({ orgId, tab, roleId }) =>
      tab === "shared" ? `shared:${orgId}` : `organisation:${orgId}:${roleId ?? ""}`,
    Organisations: () => "organisations",
    Settings: () => "settings",
    Account: () => "account",
    AgentToken: ({ tokenId }) => `token:${tokenId}`,
    AgentPairing: () => "pairing",
    Node: ({ roleId }) => `node:${roleId ?? ""}`,
    Recipes: () => "recipes",
    NewRecipe: () => "new-recipe",
    Recipe: ({ recipeId }) => `recipe:${recipeId}`,
    NodeSetup: () => "setup",
    AcceptInvite: () => "invite",
    ShortLink: ({ kind, code }) => `link:${kind}:${code}`,
    NotFound: () => "not-found",
  });

export const sameScreen = (target: string) => {
  const wanted = parseRoute(target);
  const key = screenKey(wanted);
  return (location: string) => {
    const route = parseRoute(location);
    return (
      screenKey(route) === key ||
      (wanted._tag === "Fleet" && route._tag === "Fleet" && route.orgId === null)
    );
  };
};

export type Root = "fleet" | "activity" | "recipes" | "settings";

export interface Up {
  readonly to: string;
  readonly label: string;
}

export interface Standing {
  readonly root: Root | null;
  readonly depth: 0 | 1 | 2;
  readonly parent: Up | null;
  readonly tab?: string;
}

const top = (root: Root | null): Standing => ({ root, depth: 0, parent: null });

const under = (depth: 1 | 2, root: Root, to: string, label: string): Standing => ({
  root,
  depth,
  parent: { to, label },
});

const setting = under(1, "settings", paths.settings, "Settings");

export const standing = (route: Route): Standing =>
  Route.match(route, {
    Fleet: () => top("fleet"),
    Feed: ({ orgId, feed }) =>
      feed === "history" ? top("activity") : under(1, "activity", paths.feed(orgId), "Activity"),
    Project: ({ orgId }) => under(1, "fleet", paths.home(orgId), "Fleet"),
    NewServer: ({ orgId, projectId }) =>
      under(2, "fleet", paths.project(projectId, "servers", orgId), "project"),
    Server: ({ orgId }) => under(2, "fleet", paths.home(orgId), "Fleet"),
    Organisation: ({ orgId, tab, roleId }) =>
      roleId === null ? setting : under(2, "settings", paths.organisation(orgId, tab), tab),
    Organisations: () => setting,
    Settings: () => top("settings"),
    Account: () => setting,
    AgentToken: () => under(2, "settings", paths.account, "account"),
    AgentPairing: () => under(2, "settings", paths.account, "account"),
    Node: ({ roleId }) =>
      roleId === null ? setting : under(2, "settings", paths.node("roles"), "roles"),
    Recipes: () => top("recipes"),
    NewRecipe: () => under(1, "recipes", paths.recipes, "recipes"),
    Recipe: ({ tab }) => ({ ...under(1, "recipes", paths.recipes, "recipes"), tab }),
    NodeSetup: () => top(null),
    AcceptInvite: () => top(null),
    ShortLink: () => top(null),
    NotFound: () => top(null),
  });

export const isRoot = (route: Route) => {
  const { depth, root } = standing(route);
  return depth === 0 && root !== null;
};

export const orgOf = (route: Route): Ids.OrgId | null => ("orgId" in route ? route.orgId : null);

export const inSettings = (route: Route) =>
  route._tag === "Organisation" ||
  route._tag === "Node" ||
  route._tag === "Account" ||
  route._tag === "AgentToken" ||
  route._tag === "AgentPairing";
