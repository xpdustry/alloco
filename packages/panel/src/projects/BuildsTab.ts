import { type Builds, Bytes, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FilterField } from "../ui/FilterField.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Group } from "../ui/Group.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { Moment } from "../ui/RelativeTime.ts";
import { BuildLogSheet } from "./BuildLogSheet.ts";
import {
  BUILD_STATES,
  buildLabel,
  dockerfileLabel,
  filterBuilds,
  shortCommit,
  sourceName,
} from "./buildSourceView.ts";
import { BuildDuration, BuildWord } from "./BuildWord.ts";
import { NewBuildDialog } from "./NewBuildDialog.ts";
import { ListBuilds } from "./projectsRecipesApi.ts";

const FILTER_FROM = 6;

const BuildsTabMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  OpenedBuild: { buildId: Ids.BuildId },
  ClosedBuild: {},
  ClickedNewBuild: {},
  ClosedNewBuild: {},
  ClickedMore: {},
  ClickedRetry: {},
});
type BuildsTabMessage = typeof BuildsTabMessage.Type;

const MARKS = {
  running: ["loader", "bg-info/10 text-info-foreground motion-safe:[&>svg]:animate-spin", null],
  needs_attention: [
    "alert",
    "bg-warning/10 text-warning-foreground",
    "bg-warning/6 hover:bg-warning/10",
  ],
  failed: [
    "error",
    "bg-destructive/10 text-destructive",
    "bg-destructive/8 hover:bg-destructive/12",
  ],
  cancelled: ["ban", "bg-muted text-muted-foreground", null],
  succeeded: ["success", "bg-success/10 text-success-foreground", null],
} as const satisfies Record<Builds.BuildState, readonly [IconName, string, string | null]>;

const TONES: Readonly<Partial<Record<Builds.BuildState, string>>> = {
  needs_attention: "text-warning-foreground",
  failed: "text-destructive-foreground",
};

const BuildRow = (h: Html.H<BuildsTabMessage>, build: Builds.Build) => {
  const { label } = BUILD_STATES[build.state];
  const [icon, look, highlight] = MARKS[build.state];
  const path = dockerfileLabel(build);
  const pruned = build.state === "succeeded" && !build.imageAvailable;
  const word = (place: string) => BuildWord(h, { key: `${place}-${build.id}`, props: { build } });
  return h.li
    .key(build.id)
    .class(
      cn(
        "group relative grid grid-cols-build items-center gap-x-2 px-4 py-2 text-xs text-muted-foreground transition-colors @md:gap-x-3 @2xl:grid-cols-build-medium @4xl:grid-cols-build-wide pointer-coarse:py-2.5 phone:px-4 phone:py-2.5",
        highlight ?? "hover:bg-accent/40 has-focus-visible:bg-accent/40",
      ),
    )
    .children(
      Hint(h, {
        key: `open-${build.id}`,
        props: {
          text: label,
          label: `View log for ${buildLabel(build)}, ${label}`,
          look: "row-start-1 w-fit cursor-pointer outline-none after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset @max-4xl:row-span-2",
        },
        onEmit: { Pressed: () => BuildsTabMessage.OpenedBuild({ buildId: build.id }) },
        slots: {
          content: [
            h.span
              .class("grid size-7 place-items-center rounded-lg", look)
              .children(Icon(h, icon, "size-4")),
          ],
        },
      }),
      h.div
        .class(
          "min-w-0 truncate text-sm font-medium text-foreground @max-4xl:col-start-2 @max-4xl:row-start-1 phone:font-semibold",
        )
        .children(
          sourceName(build.repository),
          path === "Dockerfile"
            ? null
            : h.span
                .class(
                  "ml-2 hidden font-mono text-xs font-normal text-muted-foreground @2xl:inline",
                )
                .children(path),
        ),
      h.div
        .class(
          "flex min-h-6 min-w-0 items-center gap-2 font-mono @max-4xl:col-start-2 @max-4xl:row-start-2",
        )
        .children(
          h.span
            .class("inline-flex min-w-0 items-center gap-1")
            .children(
              Icon(h, "git", "size-3.5 shrink-0"),
              h.span.class("truncate").children(build.ref),
            ),
          build.commit === null
            ? null
            : h.span
                .key("commit")
                .class("shrink-0 desk:@sm:hidden")
                .children(shortCommit(build.commit)),
          build.commit === null
            ? null
            : h.span
                .key("copy-commit")
                .class("relative hidden shrink-0 desk:@sm:inline-flex")
                .children(
                  CopyValue(h, {
                    key: `commit-${build.id}`,
                    props: {
                      text: build.commit,
                      what: "Commit",
                      shown: shortCommit(build.commit),
                    },
                  }),
                ),
        ),
      h.div
        .class(
          cn(
            "flex items-center gap-1.5 @max-2xl:hidden @2xl:@max-4xl:row-span-2",
            TONES[build.state],
          ),
        )
        .children(
          pruned
            ? "Image pruned"
            : build.state !== "running" && build.imageBytes !== null
              ? [Icon(h, "package", "size-3.5"), Bytes.format(build.imageBytes)]
              : word("wide"),
        ),
      h.span
        .class("text-right @max-2xl:col-start-3 @max-2xl:row-start-2 @2xl:@max-4xl:row-span-2")
        .children(BuildDuration(h, { key: `took-${build.id}`, props: { build } })),
      h.span
        .class(
          "w-fit justify-self-end @max-2xl:col-start-3 @max-2xl:row-start-1 @2xl:@max-4xl:row-span-2",
        )
        .children(
          h.span.class("sr-only").children("Started "),
          Moment(h, { key: `started-${build.id}`, props: { at: build.createdAt } }),
        ),
      Icon(h, "chevronRight", "size-4 group-hover:text-foreground @max-4xl:row-span-2"),
      pruned || build.state === "running" || build.state === "cancelled"
        ? h.span
            .key("narrow")
            .class("col-span-2 col-start-2 @2xl:hidden")
            .children(pruned ? "Image pruned" : word("narrow"))
        : null,
    );
};

const createCheck = (projectId: Ids.ProjectId) => ({
  action: "build.create" as const,
  targets: { project: projectId },
});

export const BuildsTab = Html.component({
  name: "BuildsTab",
  props: Schema.Struct({ projectId: Ids.ProjectId, orgId: Ids.OrgId }),
  model: Schema.Struct({
    search: Schema.String,
    opened: Schema.NullOr(
      Schema.Struct({ buildId: Ids.BuildId, shown: Schema.Boolean, round: Schema.Finite }),
    ),
    creating: Schema.Boolean,
  }),
  message: BuildsTabMessage,
  queries: {
    builds: {
      query: ListBuilds,
      args: ({ props }) => ({ projectId: props.projectId, deployable: false }),
    },
    access: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: [createCheck(props.projectId)] }),
    },
  },
}).make({
  init: () => ({ search: "", opened: null, creating: false }),
  update: {
    UpdatedSearch: ($, { search }) => $.evolve({ search }),
    OpenedBuild: ($, { buildId }) =>
      $.evolve({
        opened: (before) => ({ buildId, shown: true, round: (before?.round ?? 0) + 1 }),
        creating: false,
      }),
    ClosedBuild: ($) =>
      $.evolve({ opened: (before) => (before === null ? null : { ...before, shown: false }) }),
    ClickedNewBuild: ($) => $.evolve({ creating: true }),
    ClosedNewBuild: ($) => $.evolve({ creating: false }),
    ClickedMore: ($) => $.loadMore("builds"),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { search, opened, creating }) => {
    const { projectId, orgId } = h.props;
    const read = h.queries.builds;
    const list = retainedQueryValue(read);
    const builds = list?.items ?? [];
    const more = list !== null && list.more._tag !== "End";
    const shown = filterBuilds(builds, search);
    const filtering = Str.isNonEmpty(search.trim());
    const total = more ? `${builds.length}+` : builds.length;
    const first = shown[0];
    const history = () =>
      builds.length === 0
        ? EmptyState(h, {
            icon: "archive",
            title: "No builds yet",
            description: "Build an image from a Git repository, then use it to create a server.",
            className: "py-10",
          })
        : shown.length === 0
          ? EmptyState(h, {
              icon: "search",
              title: more ? `No match in the ${builds.length} builds loaded` : "No matching builds",
              ...(more ? { description: "Load more to search older ones." } : {}),
              action: [
                Button(h, {
                  size: "sm",
                  onPress: BuildsTabMessage.UpdatedSearch({ search: "" }),
                  children: ["Clear filter"],
                }),
              ],
            })
          : h.ul
              .key("rows")
              .class("divide-y")
              .attr("aria-label", "Build history")
              .children(shown.map((build) => BuildRow(h, build)));
    return h.div.class("flex min-w-0 flex-col gap-4").children(
      Group(h, {
        id: h.id("builds"),
        className: "@container/builds",
        icon: "hammer",
        title: "Builds",
        count: list === null ? undefined : filtering ? { shown: shown.length, total } : `${total}`,
        actions: [
          GatedButton(h, {
            key: "new",
            props: {
              label: "New build",
              icon: "plus",
              opensDialog: true,
              gate: gateOf(h.queries.access, createCheck(projectId)),
            },
            onEmit: { Pressed: () => BuildsTabMessage.ClickedNewBuild() },
          }),
        ],
        toolbar: [
          builds.length < FILTER_FROM && Str.isEmpty(search)
            ? null
            : FilterField(h, {
                label: "Filter builds",
                placeholder: more ? "Filter loaded builds" : `Filter ${builds.length} builds`,
                value: search,
                ...(filtering && first !== undefined
                  ? { onEnter: BuildsTabMessage.OpenedBuild({ buildId: first.id }) }
                  : {}),
                onUpdate: (typed) => BuildsTabMessage.UpdatedSearch({ search: typed }),
              }),
        ],
        children: [
          ...ReadState(h, {
            result: read,
            what: "builds",
            className: "m-4",
            onRetry: BuildsTabMessage.ClickedRetry(),
            children: () => [history()],
          }),
          list === null || !more
            ? null
            : h.div
                .key("more")
                .class("flex flex-col items-center gap-2 border-t border-border p-2")
                .children(
                  list.more._tag === "Failed" ? ProblemBanner(h, { error: list.more.error }) : null,
                  Button(h, {
                    variant: "ghost",
                    size: "sm",
                    loading: list.more._tag === "Loading",
                    onPress: BuildsTabMessage.ClickedMore(),
                    children: ["Load more"],
                  }),
                ),
        ],
      }),
      creating
        ? NewBuildDialog(h, {
            key: "new-build",
            props: { projectId, orgId, recent: builds },
            onEmit: {
              Started: ({ buildId }) => BuildsTabMessage.OpenedBuild({ buildId }),
              Closed: () => BuildsTabMessage.ClosedNewBuild(),
            },
          })
        : null,
      opened === null
        ? null
        : BuildLogSheet(h, {
            key: `build-${opened.round}`,
            props: { projectId, orgId, buildId: opened.buildId, open: opened.shown },
            onEmit: {
              Closed: () => BuildsTabMessage.ClosedBuild(),
              Rebuilt: ({ buildId }) => BuildsTabMessage.OpenedBuild({ buildId }),
            },
          }),
    );
  },
});
