import { type Access, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListPins } from "../account/shared/accountOrgNodeApi.ts";
import { ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import {
  CheckAccess,
  decisionsOf,
  GetOrganisation,
  GetProject,
  ListVolumes,
} from "../api/sharedQueries.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { paths, ProjectTab } from "../navigation/routes.ts";
import { isRunning } from "../server/unitView.ts";
import { Asked, ask, ShellDialogs } from "../shell/ShellDialogs.ts";
import { PinnedMark, WorkspaceSwitch } from "../shell/WorkspaceSwitch.ts";
import { accentOf } from "../ui/accent.ts";
import { Button, ROUND } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Gone } from "../ui/Gone.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon } from "../ui/Icons.ts";
import { LazyPending, preloadAll } from "../ui/LazyPending.ts";
import { Page } from "../ui/Page.ts";
import { problemOf } from "../ui/problem.ts";
import { SectionNav } from "../ui/SectionNav.ts";
import { Viewport } from "../ui/Viewport.ts";
import { BuildsTab } from "./BuildsTab.ts";
import { accessGate, checksOf } from "./decisionGates.ts";
import { PendingBlock } from "./formFields.ts";
import { ProjectTile } from "./projectGlyphs.ts";
import { ProjectMenu } from "./ProjectMenu.ts";
import { ProjectServersTab } from "./ProjectServersTab.ts";

const AccessSection = Component.lazy("ProjectAccess", () =>
  import("../org/AccessSection.ts").then((module) => module.AccessSection),
);
const AuditHistory = Component.lazy("ProjectHistory", () =>
  import("../history/AuditHistoryScreen.ts").then((module) => module.AuditHistory),
);
const ProjectNetworkPanel = Component.lazy("ProjectNetworkPanel", () =>
  import("./ProjectNetworkPanel.ts").then((module) => module.ProjectNetworkPanel),
);
const UnitVariablesPanel = Component.lazy("ProjectVariables", () =>
  import("../unit-sections/UnitVariablesPanel.ts").then((module) => module.UnitVariablesPanel),
);
const VolumesPanel = Component.lazy("ProjectVolumes", () =>
  import("../volumes/VolumesPanel.ts").then((module) => module.VolumesPanel),
);

const LOADS: { readonly [Tab in ProjectTab]?: ReadonlyArray<Component.Lazy.Any> } = {
  volumes: [VolumesPanel],
  variables: [UnitVariablesPanel],
  network: [ProjectNetworkPanel],
  access: [AccessSection],
  history: [AuditHistory],
};

export const preloadProjectSection = (tab: ProjectTab) => preloadAll(LOADS[tab]);

const TAB_LABELS: Readonly<Record<ProjectTab, string>> = {
  servers: "Servers",
  builds: "Builds",
  volumes: "Volumes",
  variables: "Variables",
  network: "Network",
  access: "Access",
  history: "Activity",
};

const CREATE = 0;
const UPDATE = 1;
const CONFIG = 2;
const MEMBERS = 3;
const BUILDS = 4;

const NEEDS: Readonly<Partial<Record<ProjectTab, number>>> = {
  builds: BUILDS,
  volumes: CONFIG,
  variables: CONFIG,
  access: MEMBERS,
};

const projectChecks = (project: Ids.ProjectId): ReadonlyArray<Access.Check> => {
  const scope = `project:${project}` as const;
  return [
    { action: "unit.create", targets: { project } },
    { action: "project.update", targets: { project } },
    { action: "config.read", targets: { scope } },
    { action: "member.list", targets: { scope } },
    { action: "build.list", targets: { project } },
  ];
};

const ProjectOverviewMessage = UiSchema.TaggedEnum({
  ClickedCustomize: {},
  ClickedNewServer: { orgId: Ids.OrgId },
  ClickedRetry: {},
});

export const ProjectOverviewScreen = Html.component({
  name: "ProjectOverviewScreen",
  props: Schema.Struct({
    projectId: Ids.ProjectId,
    tab: ProjectTab,
    /** The section to mark in the strip: the next one while it loads. */
    marked: Schema.optionalKey(ProjectTab),
  }),
  model: Schema.Struct({}),
  message: ProjectOverviewMessage,
  reads: { viewport: Viewport },
  queries: {
    project: {
      query: GetProject,
      args: ({ props }) => ({ params: { projectId: props.projectId } }),
    },
    organisation: {
      query: GetOrganisation,
      args: ({ queries }) => {
        const project = retainedQueryValue(queries.project)?.project;
        return project === undefined ? undefined : { params: { orgId: project.organisationId } };
      },
    },
    units: {
      query: ListUnits,
      args: ({ props }) => ({ params: { projectId: props.projectId } }),
    },
    pins: { query: ListPins, args: () => ({}) },
    access: {
      query: CheckAccess,
      args: ({ props }) => checksOf(projectChecks(props.projectId)),
    },
    volumes: {
      query: ListVolumes,
      args: ({ props, queries }) =>
        decisionsOf(queries.access)?.[CONFIG]?.status === "allow"
          ? { params: { projectId: props.projectId } }
          : undefined,
    },
  },
}).make({
  init: () => ({}),
  update: {
    ClickedCustomize: ($) => {
      const project = retainedQueryValue($.queries.project)?.project;
      return project === undefined
        ? $.model
        : $.send(ShellDialogs, ask(Asked.CustomizeProject({ project })));
    },
    ClickedNewServer: ($, { orgId }) =>
      $.run(
        GoTo.make({ to: paths.newServer($.props.projectId, undefined, orgId) }).pipe(
          Command.asNoop,
        ),
      ),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h) => {
    const { projectId, tab, marked = tab } = h.props;
    const { shell } = h.reads.viewport;
    const read = h.queries.project;
    const project = retainedQueryValue(read)?.project ?? null;
    if (project === null) {
      const failed = AsyncResult.isFailure(read);
      const gone = failed && problemOf(read.cause).status === 404;
      return Page(h, {
        shell,
        up: { to: paths.fleet, label: "Fleet" },
        title: gone ? "Project" : undefined,
        children: [
          gone
            ? Gone(h, { what: "Project", back: { to: paths.fleet, label: "Go home" } })
            : failed
              ? ProblemBanner(h, {
                  title: "Could not load this project",
                  error: read.cause,
                  retry: { onPress: ProjectOverviewMessage.ClickedRetry(), pending: read.waiting },
                })
              : PendingBlock(h, "Loading project"),
        ],
      });
    }
    const orgId = project.organisationId;
    const units = retainedQueryValue(h.queries.units)?.units ?? null;
    const pinned = retainedQueryValue(h.queries.pins)?.projects.includes(projectId) === true;
    const gate = (index: number) => accessGate(h.queries.access, index);
    const mayCreate = gate(CREATE).allowed;
    const mayCustomize = gate(UPDATE).allowed;
    const decisions = decisionsOf(h.queries.access);
    const refused = (id: ProjectTab) => {
      const need = NEEDS[id];
      const decision = need === undefined ? undefined : decisions?.[need];
      return decision === undefined || decision.status === "allow"
        ? null
        : (decision.reason ?? "Ask an owner of this project for access.");
    };
    const counts: Readonly<Partial<Record<ProjectTab, number | null>>> =
      shell === "phone"
        ? {}
        : {
            servers: units?.length ?? null,
            volumes: retainedQueryValue(h.queries.volumes)?.volumes.length ?? null,
          };
    const menu = ProjectMenu(h, {
      key: "actions",
      props: { project, pinned, canCreate: false, canCustomize: mayCustomize, look: "header" },
    });
    const facts =
      units === null
        ? null
        : h.span
            .class("shrink-0")
            .children(`${units.filter(isRunning).length} of ${units.length} running`);
    const mark = ProjectTile(
      h,
      project,
      "size-11 rounded-xl ring-1 ring-current/15 ring-inset [&_svg]:size-5",
    );
    const fallback = (result: Component.Lazy.Result) => LazyPending(h, result);
    const refusal = refused(tab);
    const sections = {
      servers: () => [
        ProjectServersTab(h, {
          key: "servers",
          props: { projectId, projectName: project.name, orgId, mayCreate },
        }),
      ],
      builds: () => [BuildsTab(h, { key: "builds", props: { projectId, orgId } })],
      volumes: () => [
        VolumesPanel(h, { key: "volumes", props: { orgId, projectId, unitId: null }, fallback }),
      ],
      variables: () => [
        UnitVariablesPanel(h, {
          key: "variables",
          props: { owner: { kind: "project", id: projectId } },
          fallback,
        }),
      ],
      network: () => [
        ProjectNetworkPanel(h, { key: "network", props: { projectId, orgId }, fallback }),
      ],
      access: () => [
        AccessSection(h, {
          key: "access",
          props: { target: { kind: "project", org: orgId, project: projectId } },
          fallback,
        }),
      ],
      history: () => [
        AuditHistory(h, {
          key: "history",
          props: { scope: `project:${projectId}`, extra: "operations" },
          fallback,
        }),
      ],
    } as const;
    return Page(h, {
      shell,
      up: { to: paths.home(orgId), label: "Fleet" },
      title: project.name,
      heading: [
        h.span
          .class("inline-flex max-w-full min-w-0 items-center gap-1.5")
          .children(h.span(project.name), pinned ? PinnedMark(h) : null),
      ],
      phoneHeading: [
        WorkspaceSwitch(h, {
          key: "switch",
          props: { orgId, projectId, name: project.name, pinned },
        }),
      ],
      printed: true,
      artwork: { id: project.id, accent: accentOf(project) },
      leading: [
        mayCustomize
          ? Hint(h, {
              key: "customize",
              props: {
                text: "Customize project",
                label: `Customize ${project.name}`,
                look: "shrink-0 cursor-pointer rounded-xl focus-ring hover:ring-1 hover:ring-border",
              },
              onEmit: { Pressed: () => ProjectOverviewMessage.ClickedCustomize() },
              slots: { content: [mark] },
            })
          : mark,
      ],
      meta: [facts],
      phoneMeta: [
        h.span
          .attr("data-facts", "")
          .children(
            h.span
              .class("truncate")
              .children(retainedQueryValue(h.queries.organisation)?.organisation.name ?? "Fleet"),
            facts,
          ),
      ],
      actions: [
        mayCreate
          ? Button(h, {
              variant: "outline",
              label: "New server",
              className:
                "border-white/20 bg-sidebar text-foreground hover:bg-card dark:border-white/20 dark:bg-sidebar dark:hover:bg-card",
              onPress: ProjectOverviewMessage.ClickedNewServer({ orgId }),
              children: [Icon(h, "plus"), "New server"],
            })
          : null,
        menu,
      ],
      phoneActions: [
        mayCreate
          ? Button(h, {
              variant: "ghost",
              size: "icon",
              className: ROUND,
              label: "New server",
              onPress: ProjectOverviewMessage.ClickedNewServer({ orgId }),
              children: [Icon(h, "plus")],
            })
          : null,
        menu,
      ],
      nav: [
        SectionNav(h, {
          label: "Project sections",
          value: marked,
          items: ProjectTab.literals
            .filter((id) => refused(id) === null)
            .map((id) => {
              const count = counts[id];
              return {
                id,
                label: TAB_LABELS[id],
                to: paths.project(projectId, id, orgId),
                ...(count === undefined ? {} : { count }),
              };
            }),
        }),
      ],
      children: [
        AsyncResult.isFailure(read)
          ? h.div.key("outdated").children(
              ProblemBanner(h, {
                title: "Could not refresh this project",
                raised: false,
                error: read.cause,
                retry: { onPress: ProjectOverviewMessage.ClickedRetry(), pending: read.waiting },
              }),
            )
          : null,
        h.div
          .key(tab)
          .class("flex min-w-0 flex-1 flex-col gap-7 phone:gap-6")
          .children(
            refusal === null
              ? sections[tab]()
              : EmptyState(h, {
                  icon: "lock",
                  title: "You do not have access to this section",
                  description: refusal,
                  className: "py-24",
                }),
          ),
      ],
    });
  },
});
