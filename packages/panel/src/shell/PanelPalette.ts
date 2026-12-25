import { Access, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListOrganisations, ListProjects, ListRecipes, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { CommandPalette } from "../palette/CommandPalette.ts";
import type { CommandPaletteItem } from "../palette/CommandPaletteItem.ts";
import { iconOf } from "../ui/recipeIcons.ts";
import { checksIn, openGroups, type Scope, SCOPES, settingsGroups } from "./settingsPages.ts";

const PaletteMessage = UiSchema.TaggedEnum({
  Opened: {},
  RequestedOpen: { open: Schema.Boolean },
  Picked: { to: Schema.String },
  ClickedRetry: {},
});

const PaletteEvents = UiSchema.TaggedEnum({ RequestedOpen: { open: Schema.Boolean } });

const WORDS: Readonly<Record<Scope, string>> = {
  org: "settings organisation",
  node: "settings node admin",
  you: "settings agents",
};

/** What else people call a page. */
const ALIASES: Readonly<Record<string, string>> = {
  "node.history": "history audit",
  "node.people": "access",
  "node.roles": "access",
  "org.shared": "shares other organisations",
};

/** Ctrl+K: every server, project, page and recipe the person can open. An item's ID is its path. */
export const PanelPalette = Html.component({
  name: "PanelPalette",
  props: Schema.Struct({
    open: Schema.Boolean,
    me: Access.Me,
    orgId: Schema.NullOr(Ids.OrgId),
  }),
  model: Schema.Struct({
    /** Goes on reading what it shows while it closes. */
    asked: Schema.Boolean,
  }),
  message: PaletteMessage,
  events: PaletteEvents,
  queries: {
    organisations: {
      query: ListOrganisations,
      args: ({ model }) => (model.asked ? {} : undefined),
    },
    projects: {
      queryMany: ListProjects,
      args: ({ model, queries }) =>
        model.asked
          ? (retainedQueryValue(queries.organisations)?.organisations.map(({ id }) => ({
              params: { orgId: id },
            })) ?? [])
          : [],
    },
    units: {
      queryMany: ListUnits,
      args: ({ queries }) =>
        queries.projects.flatMap(
          ({ result }) =>
            retainedQueryValue(result)?.projects.map(({ id }) => ({ params: { projectId: id } })) ??
            [],
        ),
    },
    recipes: {
      query: ListRecipes,
      args: ({ model }) => (model.asked ? { query: {} } : undefined),
    },
    access: {
      query: CheckAccess,
      args: ({ props: { me, orgId }, model }) =>
        model.asked ? { checks: checksIn(settingsGroups(me, orgId)) } : undefined,
    },
  },
}).make({
  init: ($) => ({ asked: $.props.open }),
  onPropsChange: ({ open }, previous) =>
    open && !previous.open ? PaletteMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set({ asked: true }),
    RequestedOpen: ($, { open }) => $.emit(PaletteEvents.RequestedOpen({ open })),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
    Picked: ($, { to }) =>
      $.set($.model)
        .emit(PaletteEvents.RequestedOpen({ open: false }))
        .run(GoTo.make({ to }).pipe(Command.asNoop)),
  },
  view: (h) => {
    const { open, me, orgId } = h.props;
    const { queries } = h;
    const organisations = retainedQueryValue(queries.organisations)?.organisations ?? [];
    const many = organisations.length > 1;
    const names = new Map(organisations.map(({ id, name }) => [id, name]));
    const recipes = retainedQueryValue(queries.recipes)?.recipes ?? [];
    const projects = queries.projects.flatMap(
      ({ result }) => retainedQueryValue(result)?.projects ?? [],
    );
    const byId = new Map(projects.map((project) => [project.id, project]));
    const items: ReadonlyArray<CommandPaletteItem> = [
      ...queries.units
        .flatMap(({ result }) => retainedQueryValue(result)?.units ?? [])
        .map((unit): CommandPaletteItem => {
          const { id, name } = unit;
          const project = byId.get(unit.projectId);
          const recipe = recipes.find((each) => each.id === unit.recipeId);
          const owner = project && names.get(project.organisationId);
          return {
            id: paths.server(id, "overview", project?.organisationId ?? null),
            group: "Servers",
            label: name,
            mark: { unit, icon: recipe === undefined ? null : iconOf(recipe) },
            below: [...(many && owner !== undefined ? [owner] : []), project?.name ?? ""],
            keywords: `${owner ?? ""} ${project?.name ?? ""} ${id}`,
          };
        }),
      ...projects.map((project): CommandPaletteItem => {
        const owner = names.get(project.organisationId) ?? "";
        return {
          id: paths.project(project.id, "servers", project.organisationId),
          group: "Projects",
          label: project.name,
          mark: { project },
          ...(many ? { below: [owner] } : {}),
          keywords: `${owner} ${project.id}`,
        };
      }),
      ...(orgId === null
        ? []
        : ([
            {
              id: paths.home(orgId),
              group: "Pages",
              label: "Fleet",
              icon: "layers",
              keywords: "home",
            },
            {
              id: paths.feed(orgId),
              group: "Pages",
              label: "Activity",
              icon: "history",
              keywords: "history",
            },
            {
              id: paths.feed(orgId, "operations"),
              group: "Pages",
              label: "Operations",
              icon: "activity",
              keywords: "running stuck",
            },
            {
              id: paths.feed(orgId, "alerts"),
              group: "Pages",
              label: "Alerts",
              icon: "bell",
              keywords: "faults",
            },
            {
              id: paths.feed(orgId, "backups"),
              group: "Pages",
              label: "Backups",
              icon: "archive",
              keywords: "restore archive",
            },
          ] as const)),
      {
        id: paths.organisations,
        group: "Pages",
        label: "All organisations",
        icon: "building",
        keywords: "orgs",
      },
      { id: paths.recipes, group: "Pages", label: "Recipes", icon: "scroll" },
      ...(openGroups(settingsGroups(me, orgId), queries.access) ?? []).flatMap(({ scope, pages }) =>
        pages.map(({ id, label, icon, to }): CommandPaletteItem => ({
          id: to,
          group: "Pages",
          label,
          icon,
          detail: SCOPES[scope].label,
          detailTone: SCOPES[scope].tint,
          keywords: `${WORDS[scope]} ${ALIASES[id] ?? ""}`,
        })),
      ),
      ...recipes.map(({ id, name, slug }): CommandPaletteItem => ({
        id: paths.recipe(id),
        group: "Recipes",
        label: name,
        icon: "scroll",
        below: [slug],
        belowCode: true,
        keywords: id,
      })),
      ...(many
        ? organisations.map(({ id, name }): CommandPaletteItem => ({
            id: `${paths.home(id)}?`,
            group: "Organisations",
            label: name,
            icon: "building",
          }))
        : []),
    ];
    const reads = [
      queries.organisations,
      ...queries.projects.map(({ result }) => result),
      ...queries.units.map(({ result }) => result),
    ];
    const lost = reads.flatMap((read) => (read._tag === "Failure" ? [read] : []))[0];
    const failure = lost ?? (queries.recipes._tag === "Failure" ? queries.recipes : undefined);
    return CommandPalette(h, {
      key: "palette",
      props: {
        open,
        items,
        loading: open && [...reads, queries.recipes].some((read) => read._tag === "Initial"),
        ...(failure === undefined
          ? {}
          : {
              failed: {
                title:
                  lost === undefined
                    ? "Could not load recipes"
                    : "Some servers and projects could not be loaded",
                error: failure.cause,
                pending: failure.waiting,
              },
            }),
      },
      onEmit: {
        RequestedOpen: () => PaletteMessage.RequestedOpen({ open: true }),
        RequestedClose: () => PaletteMessage.RequestedOpen({ open: false }),
        Retried: () => PaletteMessage.ClickedRetry(),
        Picked: ({ id }) => PaletteMessage.Picked({ to: id.replace(/\?$/u, "") }),
      },
    });
  },
});
