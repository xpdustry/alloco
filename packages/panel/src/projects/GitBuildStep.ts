import { Builds, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { paths } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Glide } from "../ui/Glide.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { Problem } from "../ui/problem.ts";
import { BuildSourceForm } from "./BuildSourceForm.ts";
import { BUILD_STATES, failureReason, sourceName } from "./buildSourceView.ts";
import { isDeployableBuild } from "./buildStates.ts";
import { GetBuild, StartBuild } from "./projectsRecipesApi.ts";

const GitBuildMessage = UiSchema.TaggedEnum({
  EditedSource: { ready: Schema.Boolean },
  SubmittedSource: { build: Schema.Redacted(Schema.toType(Builds.BuildCreate)) },
  SucceededStart: { buildId: Ids.BuildId },
  FailedStart: { problem: Problem },
  ClickedEdit: {},
  ClickedUse: { build: Schema.toType(Builds.Build) },
  ClickedBack: {},
});

const GitBuildEvents = UiSchema.TaggedEnum({
  Started: { buildId: Schema.NullOr(Ids.BuildId) },
  Picked: { build: Schema.toType(Builds.Build) },
  Left: {},
});

/** Builds an image from a repository inside the wizard. Its arguments may be secrets, so they stay in memory. */
const EditBuild = Html.ref("GitBuildEdit", "button");
const StartBuildButton = Html.ref("GitBuildStart", "button");

const focus = (ref: typeof EditBuild) =>
  HtmlCommand.Focus.make({ ref, options: { preventScroll: true } }).pipe(Command.asNoop);

export const GitBuildStep = Html.component({
  name: "GitBuildStep",
  props: Schema.Struct({
    projectId: Ids.ProjectId,
    orgId: Ids.OrgId,
    recent: Schema.Array(Schema.toType(Builds.Build)),
  }),
  model: Schema.Struct({
    started: Schema.NullOr(
      Schema.Struct({ buildId: Ids.BuildId, repository: Schema.String, ref: Schema.String }),
    ),
    source: Schema.Struct({ repository: Schema.String, ref: Schema.String }),
    ready: Schema.Boolean,
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: GitBuildMessage,
  events: GitBuildEvents,
  queries: {
    build: {
      query: GetBuild,
      args: ({ model }) =>
        model.started === null ? undefined : { params: { buildId: model.started.buildId } },
      dropPrevious: true,
    },
  },
}).make({
  init: () => ({
    started: null,
    source: { repository: "", ref: "" },
    ready: false,
    pending: false,
    problem: null,
  }),
  update: {
    EditedSource: ($, { ready }) => $.evolve({ ready, problem: null }),
    SubmittedSource: ($, { build }) => {
      if ($.model.pending) return $.model;
      const { repository, ref } = Redacted.value(build);
      return $.evolve({ pending: true, problem: null, source: { repository, ref } }).run(
        StartBuild.make({ projectId: $.props.projectId, build }).pipe(
          Command.match({
            onSuccess: ({ buildId }) => GitBuildMessage.SucceededStart({ buildId }),
            onFailure: (problem) => GitBuildMessage.FailedStart({ problem }),
          }),
        ),
      );
    },
    SucceededStart: ($, { buildId }) =>
      $.evolve({ pending: false, started: { ...$.model.source, buildId } })
        .emit(GitBuildEvents.Started({ buildId }))
        .run(focus(EditBuild)),
    FailedStart: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClickedEdit: ($) =>
      $.evolve({ started: null })
        .emit(GitBuildEvents.Started({ buildId: null }))
        .run(focus(StartBuildButton)),
    ClickedUse: ($, { build }) => $.emit(GitBuildEvents.Picked({ build })),
    ClickedBack: ($) => $.emit(GitBuildEvents.Left()),
  },
  view: (h, { started, ready, pending, problem }) => {
    const read = h.queries.build;
    const build = started === null ? null : (retainedQueryValue(read)?.build ?? null);
    const usable = build !== null && isDeployableBuild(build);
    const status = () => {
      if (build === null) return "Build submitted. Check the project's builds for its status.";
      if (build.state === "succeeded" && !build.imageAvailable) {
        return "The built image is no longer available.";
      }
      const state = BUILD_STATES[build.state];
      return Badge(h, { variant: state.variant }).children(usable ? "Image ready" : state.label);
    };
    return h.div.class("flex min-w-0 flex-1 flex-col").children(
      Glide(h, {
        key: "body",
        content: h.div.class("wizard-fields"),
        children: [
          h.div
            .key("source")
            .attr("hidden", started === null ? undefined : "")
            .children(
              BuildSourceForm(h, {
                key: "source",
                props: {
                  orgId: h.props.orgId,
                  formId: h.id("form"),
                  recent: h.props.recent,
                  pending,
                  problem,
                },
                onEmit: {
                  Edited: ({ build }) => GitBuildMessage.EditedSource({ ready: build !== null }),
                  Submitted: (submitted) =>
                    GitBuildMessage.SubmittedSource({ build: submitted.build }),
                },
              }),
            ),
          started === null
            ? null
            : h.div
                .key("started")
                .class("grid gap-3 text-sm wrap-anywhere")
                .children(
                  h.div
                    .class("flex flex-wrap items-center gap-x-3 gap-y-1")
                    .children(
                      h.div
                        .class("min-w-0 flex-1")
                        .children(
                          h.p.class("font-semibold").children(sourceName(started.repository)),
                          h.p
                            .class(
                              "flex items-center gap-1 font-mono text-xs text-muted-foreground",
                            )
                            .children(Icon(h, "git", "size-3.5 shrink-0"), started.ref),
                        ),
                      h.span.attr("role", "status").children(status()),
                    ),
                  AsyncResult.isFailure(read) && build === null
                    ? ProblemBanner(h, { title: "Could not load the build", error: read.cause })
                    : null,
                  build === null || build.error === null
                    ? null
                    : h.p
                        .key("error")
                        .class("text-destructive-foreground")
                        .children(failureReason(build.error)),
                  h.div
                    .key("actions")
                    .class("flex flex-wrap items-center gap-3")
                    .children(
                      Button(h, {
                        size: "toolbar",
                        onPress: GitBuildMessage.ClickedEdit(),
                        children: ["Edit build"],
                      }).ref(EditBuild),
                      Link(h, paths.project(h.props.projectId, "builds", h.props.orgId))
                        .class(
                          "touch-target relative w-fit rounded text-brand focus-ring hover:underline",
                        )
                        .children("View project builds"),
                    ),
                ),
        ],
      }),
      h.div
        .key("footer")
        .class("wizard-footer")
        .children(
          Button(h, {
            variant: "ghost",
            className: "-ml-2",
            disabled: pending,
            onPress: GitBuildMessage.ClickedBack(),
            children: [Icon(h, "chevronLeft"), "Back"],
          }),
          started === null
            ? Button(h, {
                variant: "default",
                className: "ml-auto phone:flex-1",
                type: "submit",
                form: h.id("form"),
                disabled: !ready,
                loading: pending,
                children: ["Start build"],
              })
                .key("start")
                .ref(StartBuildButton)
            : usable
              ? Button(h, {
                  variant: "default",
                  className: "ml-auto phone:flex-1",
                  onPress: GitBuildMessage.ClickedUse({ build }),
                  children: ["Use build"],
                }).key("use")
              : null,
        ),
    );
  },
});
