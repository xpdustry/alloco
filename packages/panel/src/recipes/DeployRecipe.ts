import { Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ALLOWED, deniedBecause } from "../account/shared/accessGates.ts";
import { ListProjects, ListRecipes } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess, decisionsOf } from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths, ServerOrigin } from "../navigation/routes.ts";
import { Button, buttonLook, ROUND } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { Menu } from "../ui/Menu.ts";

const isProjectId = Schema.is(Ids.ProjectId);

const projectsOf = (orgId: Ids.OrgId | null) =>
  orgId === null ? undefined : { params: { orgId } };

const offeredIn = (orgId: Ids.OrgId | null) =>
  orgId === null ? undefined : { query: { organisationId: orgId } };

const checksFor = (projects: ReadonlyArray<{ readonly id: Ids.ProjectId }>) => ({
  checks: projects.map(({ id }) => ({ action: "unit.create" as const, targets: { project: id } })),
});

/** The recipes and projects of the organisation, and which of those projects take a new server. */
const where = {
  organisations: { query: GetMe, args: () => ({}) },
  offered: {
    query: ListRecipes,
    args: ({ props }: { readonly props: { readonly orgId: Ids.OrgId | null } }) =>
      offeredIn(props.orgId),
  },
  projects: {
    query: ListProjects,
    args: ({ props }: { readonly props: { readonly orgId: Ids.OrgId | null } }) =>
      projectsOf(props.orgId),
  },
};

const LINK = "rounded-sm underline underline-offset-2 focus-ring";

const DeployMessage = UiSchema.TaggedEnum({
  Picked: { projectId: Schema.String },
});

export const DeployRecipe = Html.component({
  name: "DeployRecipe",
  props: Schema.Struct({
    orgId: Schema.NullOr(Ids.OrgId),
    recipeId: Ids.RecipeId,
    name: Schema.String,
    look: Schema.Literals(["row", "header", "phone"]),
    /** Why this recipe cannot be deployed right now, such as unsaved changes. */
    blocked: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({}),
  message: DeployMessage,
  queries: {
    ...where,
    access: {
      query: CheckAccess,
      args: ({ queries }) => checksFor(retainedQueryValue(queries.projects)?.projects ?? []),
    },
  },
}).make({
  init: () => ({}),
  update: {
    Picked: ($, { projectId }) =>
      isProjectId(projectId)
        ? $.run(
            OpenPath.make({
              to: paths.newServer(
                projectId,
                ServerOrigin.Recipe({ recipeId: $.props.recipeId }),
                $.props.orgId,
              ),
            }).pipe(Command.asNoop),
          )
        : $.model,
  },
  view: (h) => {
    const { orgId, recipeId, name, look, blocked } = h.props;
    const { organisations, offered, projects, access } = h.queries;
    const primary = look !== "row";
    const box = h.span.class(
      "inline-flex min-h-7 max-w-full min-w-0 items-center text-xs text-muted-foreground",
    );
    if (
      orgId === null ||
      AsyncResult.isFailure(offered) ||
      AsyncResult.isFailure(projects) ||
      AsyncResult.isFailure(access)
    )
      return box;
    const recipes = retainedQueryValue(offered)?.recipes ?? null;
    const listed = retainedQueryValue(projects)?.projects ?? null;
    const decisions = decisionsOf(access);
    if (recipes === null || listed === null || (decisions?.length ?? -1) < listed.length)
      return box.children(
        Button(h, {
          size: primary ? "default" : "sm",
          loading: true,
          children: ["Deploy", Icon(h, "chevronDown")],
        }),
      );
    if (!recipes.some(({ id }) => id === recipeId))
      return primary ? box : box.children("Unavailable");
    const eligible = listed.filter((_, index) => decisions?.[index]?.status === "allow");
    const [first, ...rest] = eligible;
    if (first === undefined) return box;
    const shape = {
      variant: primary ? "default" : "outline",
      size: primary ? "default" : "sm",
      className: look === "phone" ? cn(ROUND, "w-auto px-3.5") : primary ? "" : "text-foreground",
    } as const;
    if (blocked !== null || rest.length === 0)
      return box.children(
        GatedButton(h, {
          key: "deploy",
          props: {
            ...shape,
            label: "Deploy",
            name: `Deploy ${name}`,
            gate: blocked === null ? ALLOWED : deniedBecause(blocked),
          },
          onEmit: { Pressed: () => DeployMessage.Picked({ projectId: first.id }) },
        }),
      );
    const place = retainedQueryValue(organisations)?.organisations.find(
      ({ id }) => id === orgId,
    )?.name;
    return box.children(
      Menu(h, {
        key: "deploy",
        props: {
          label: `Deploy ${name}`,
          look: buttonLook(shape),
          attrs: { "data-slot": "button" },
          popup: "max-w-72 min-w-48 phone:min-w-64",
          entries: eligible.map((project, index) => ({
            value: project.id,
            label: project.name,
            icon: "folder" as const,
            ...(index === 0
              ? { heading: place === undefined ? "Choose a project" : `Deploy in ${place}` }
              : {}),
          })),
        },
        onEmit: { Picked: ({ value }) => DeployMessage.Picked({ projectId: value }) },
        slots: { trigger: ["Deploy ", Icon(h, "chevronDown", "size-4")], footer: null },
      }),
    );
  },
});

const NoticeMessage = UiSchema.TaggedEnum({ ClickedRetry: {} });

/** Why a recipe has no Deploy button here. */
export const DeployNotice = Html.component({
  name: "DeployNotice",
  props: Schema.Struct({
    orgId: Schema.NullOr(Ids.OrgId),
    /** Set on the recipe's own page. */
    recipeId: Schema.NullOr(Ids.RecipeId),
  }),
  model: Schema.Struct({}),
  message: NoticeMessage,
  queries: {
    ...where,
    access: {
      query: CheckAccess,
      args: ({ queries }) => checksFor(retainedQueryValue(queries.projects)?.projects ?? []),
    },
  },
}).make({
  init: () => ({}),
  update: { ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)) },
  view: (h) => {
    const { orgId, recipeId } = h.props;
    const { organisations, offered, projects, access } = h.queries;
    const box = h.div.class("empty:hidden");
    if (orgId === null)
      return box.children(
        Link(h, paths.organisations)
          .class("text-sm", LINK)
          .children("Choose an organisation to deploy a recipe"),
      );
    const failed = AsyncResult.isFailure(offered)
      ? offered
      : AsyncResult.isFailure(projects)
        ? projects
        : AsyncResult.isFailure(access)
          ? access
          : undefined;
    if (failed !== undefined)
      return box.children(
        ProblemBanner(h, {
          title: "Could not check deployment access",
          error: failed.cause,
          retry: { onPress: NoticeMessage.ClickedRetry(), pending: failed.waiting },
        }),
      );
    const recipes = retainedQueryValue(offered)?.recipes;
    const decisions = decisionsOf(access);
    if (recipeId === null || recipes === undefined || decisions === undefined) return box;
    const place =
      retainedQueryValue(organisations)?.organisations.find(({ id }) => id === orgId)?.name ??
      "this organisation";
    const text = h.p.class("text-sm text-muted-foreground");
    if (!recipes.some(({ id }) => id === recipeId))
      return box.children(
        text.children(
          `Unavailable in ${place}. `,
          Link(h, paths.organisation(orgId)).class(LINK).children("Organisation settings"),
        ),
      );
    const listed = retainedQueryValue(projects)?.projects ?? null;
    return listed === null ||
      decisions.length < listed.length ||
      decisions.some(({ status }) => status === "allow")
      ? box
      : box.children(text.children(`No project in ${place} you can deploy to.`));
  },
});
