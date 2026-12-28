import { type Access, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListProjects } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess, decisionsOf } from "../api/sharedQueries.ts";
import { paths } from "../navigation/routes.ts";
import { ProjectTile } from "../projects/projectGlyphs.ts";
import { PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import type { MenuEntry } from "../ui/Menu.ts";
import { OrganisationMark } from "../ui/OrganisationMark.ts";
import { ScrollFade } from "../ui/ScrollFade.ts";
import { Asked, ask, ShellDialogs, ShellDialogsMessage } from "./ShellDialogs.ts";

const WorkspaceSheetMessage = UiSchema.TaggedEnum({
  Opened: {},
  Closed: {},
  ClickedNewOrganisation: {},
});
type H = Html.H<typeof WorkspaceSheetMessage.Type>;

const ROW =
  "flex min-h-11 w-full items-center gap-3 px-4 py-1.5 text-left focus-ring-inset active:bg-accent";

const PlaceRow = <const Mark extends View.Children<typeof WorkspaceSheetMessage.Type>>(
  h: H,
  options: {
    readonly to: string;
    readonly current: boolean;
    readonly mark: Mark;
    readonly label: string;
  },
) =>
  h.li.key(options.to).children(
    Link(h, options.to)
      .class(ROW)
      .attr("aria-current", options.current ? "page" : undefined)
      .on("click", WorkspaceSheetMessage.Closed())
      .children(
        options.mark,
        h.span.class("min-w-0 flex-1 truncate font-medium").children(options.label),
        options.current ? Icon(h, "check", "text-brand") : null,
      ),
  );

const PlaceSection = <const Rows extends View.Children<typeof WorkspaceSheetMessage.Type>>(
  h: H,
  options: {
    readonly label: string;
    readonly read: AsyncResult.AsyncResult<unknown, unknown>;
    readonly empty: string | null;
    readonly rows: Rows;
  },
) =>
  h.section.attr("aria-label", options.label).children(
    h.h3.class("px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground").children(options.label),
    AsyncResult.isFailure(options.read)
      ? h.div.class("mx-3 my-1").children(
          ProblemBanner(h, {
            title: `Could not load the ${options.label.toLowerCase()}`,
            error: options.read.cause,
            retry: { pending: options.read.waiting },
          }),
        )
      : options.empty === null
        ? h.ul.children(options.rows)
        : h.p
            .class("px-4 py-3 text-muted-foreground")
            .attr("role", "status")
            .children(retainedQueryValue(options.read) === null ? "Loading…" : options.empty),
  );

/** A phone's way to another project or organisation. */
export const WorkspaceSheet = Html.component({
  name: "WorkspaceSheet",
  props: Schema.Struct({
    open: Schema.Boolean,
    orgId: Ids.OrgId,
    projectId: Schema.NullOr(Ids.ProjectId),
  }),
  /** Goes on reading what it shows while it closes. */
  model: Schema.Struct({ asked: Schema.Boolean }),
  message: WorkspaceSheetMessage,
  queries: {
    organisations: {
      query: GetMe,
      args: ({ model }) => (model.asked ? {} : undefined),
    },
    projects: {
      query: ListProjects,
      args: ({ model, props }) => (model.asked ? { params: { orgId: props.orgId } } : undefined),
    },
    access: {
      query: CheckAccess,
      args: ({ model }) =>
        model.asked ? { checks: [{ action: "org.create" as const, targets: {} }] } : undefined,
    },
  },
}).make({
  init: ($) => ({ asked: $.props.open }),
  onPropsChange: ({ open }, previous) =>
    open && !previous.open ? WorkspaceSheetMessage.Opened() : undefined,
  update: {
    Opened: () => ({ asked: true }),
    Closed: ($) => $.send(ShellDialogs, ShellDialogsMessage.Closed()),
    ClickedNewOrganisation: ($) => $.send(ShellDialogs, ask(Asked.NewOrganisation())),
  },
  view: (h) => {
    const { orgId, projectId } = h.props;
    const { organisations, projects, access } = h.queries;
    const orgs = retainedQueryValue(organisations)?.organisations ?? [];
    const own = retainedQueryValue(projects)?.projects ?? [];
    const here = orgs.find(({ id }) => id === orgId)?.name;
    return Dialog(h, {
      key: "places",
      open: h.props.open,
      search: true,
      title: "Switch workspace",
      onClose: WorkspaceSheetMessage.Closed(),
      body: () => [
        h.div
          .class("phone-sheet-bottom min-h-0 flex-1 overflow-y-auto overscroll-contain")
          .onMount(ScrollFade())
          .children(
            PlaceSection(h, {
              label: here === undefined ? "Projects" : `Projects in ${here}`,
              read: projects,
              empty: own.length === 0 ? "No projects yet" : null,
              rows: own.map((project) =>
                PlaceRow(h, {
                  to: paths.project(project.id, "servers", orgId),
                  current: project.id === projectId,
                  mark: [ProjectTile(h, project, "size-8")],
                  label: project.name,
                }),
              ),
            }),
            PlaceSection(h, {
              label: "Organisations",
              read: organisations,
              empty: orgs.length === 0 ? "No organisation" : null,
              rows: orgs.map((organisation) =>
                PlaceRow(h, {
                  to: paths.home(organisation.id),
                  current: organisation.id === orgId && projectId === null,
                  mark: [OrganisationMark(h, organisation)],
                  label: organisation.name,
                }),
              ),
            }),
            h.div.class("mt-2 border-t pt-1").children(
              Link(h, paths.organisations)
                .class(cn(ROW, "text-muted-foreground"))
                .on("click", WorkspaceSheetMessage.Closed())
                .children(
                  h.span
                    .class("grid size-8 shrink-0 place-items-center")
                    .children(Icon(h, "building", "size-4.5")),
                  "All organisations",
                ),
              decisionsOf(access)?.[0]?.status === "allow"
                ? PlainButton(h)
                    .class(cn(ROW, "text-muted-foreground"))
                    .on("click", WorkspaceSheetMessage.ClickedNewOrganisation())
                    .children(
                      h.span
                        .class("grid size-8 shrink-0 place-items-center")
                        .children(Icon(h, "plus", "size-4.5")),
                      "New organisation",
                    )
                : null,
            ),
          ),
      ],
    });
  },
});

const WorkspaceSwitchMessage = UiSchema.TaggedEnum({ Clicked: {} });

/** A phone header's title, which leads to another project or organisation. */
export const WorkspaceSwitch = Html.component({
  name: "WorkspaceSwitch",
  props: Schema.Struct({ name: Schema.String, pinned: Schema.Boolean }),
  model: Schema.Struct({}),
  message: WorkspaceSwitchMessage,
}).make({
  init: () => ({}),
  update: { Clicked: ($) => $.send(ShellDialogs, ask(Asked.SwitchWorkspace())) },
  view: (h) => {
    const { name, pinned } = h.props;
    return PlainButton(h)
      .class(
        "touch-target relative flex max-w-full min-w-0 items-center gap-1 rounded-md focus-ring-inset active:bg-accent/50",
      )
      .attrs({ "aria-haspopup": "dialog", "aria-label": `Switch workspace, ${name}` })
      .on("click", WorkspaceSwitchMessage.Clicked())
      .children(
        h.span.class("min-w-0 truncate").children(name, pinned ? PinnedMark(h, "ml-1.5") : null),
        Icon(h, "chevronDown", "text-foreground/85"),
      );
  },
});

const NEW = "new";

export const organisationEntries = (
  organisations: ReadonlyArray<Access.Organisation>,
  current: Ids.OrgId | null,
  canCreate: boolean,
): ReadonlyArray<MenuEntry> => [
  ...organisations.map(({ id, name }, at) => ({
    value: paths.home(id),
    label: name,
    mark: { organisation: { id, name } },
    checked: id === current,
    ...(at === 0 ? { heading: "Organisations" } : {}),
  })),
  {
    value: paths.organisations,
    label: "All organisations",
    icon: "building",
    separated: organisations.length > 0,
  },
  ...(canCreate ? [{ value: NEW, label: "New organisation", icon: "plus" } as const] : []),
];

/** Where a picked entry leads, or null for the dialog that makes an organisation. */
export const pickedOrganisation = (value: string) => (value === NEW ? null : value);

export const PinnedMark = <M>(h: Html.H<M>, className?: string) =>
  Icon(h, "pin", cn("inline size-3.5 shrink-0 align-baseline", className)).attrs({
    role: "img",
    "aria-label": "Pinned",
    "aria-hidden": undefined,
  });
