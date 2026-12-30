import { Builds, Bytes, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { bothOf, gateOf } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths, ServerOrigin } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.ts";
import { buttonLook, PlainButton } from "../ui/Button.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { DataSize } from "../ui/DataSize.ts";
import { Dialog } from "../ui/Dialog.ts";
import { FoldGlyph } from "../ui/Disclosure.ts";
import { Fold } from "../ui/Fold.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { PlainValue } from "../ui/PlainValue.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { plainOutput } from "./buildLogBuffer.ts";
import { BuildOutput } from "./BuildOutput.ts";
import {
  BUILD_STATES,
  buildLabel,
  dockerfileLabel,
  isGitBuild,
  failureReason,
  rebuildOf,
  shortCommit,
  buildName,
} from "./buildSourceView.ts";
import { isActiveBuild, isDeployableBuild } from "./buildStates.ts";
import { BuildDuration, BuildWord } from "./BuildStatus.ts";
import { CancelBuild, CancelDeploy, GetBuild, StartBuild } from "./projectsRecipesApi.ts";

const BuildLogMessage = UiSchema.TaggedEnum({
  ClickedClose: {},
  ClickedCancelBuild: {},
  ClickedKeepBuild: {},
  ConfirmedCancelBuild: {},
  SucceededCancel: {},
  FailedCancel: { problem: Problem },
  ClickedRebuild: { build: Schema.toType(Builds.Build) },
  SucceededRebuild: { buildId: Ids.BuildId },
  FailedRebuild: { problem: Problem },
  ClickedNewServer: {},
  ToggledDetails: { open: Schema.Boolean },
  ToggledError: { open: Schema.Boolean },
});
type H = Html.H<typeof BuildLogMessage.Type>;

const BuildLogEvents = UiSchema.TaggedEnum({
  Closed: {},
  Rebuilt: { buildId: Ids.BuildId },
});

const Props = Schema.Struct({
  projectId: Ids.ProjectId,
  orgId: Ids.OrgId,
  buildId: Ids.BuildId,
  open: Schema.Boolean,
  /** For the build of a server's deploy, which is stopped as part of that deploy. */
  deployOf: Schema.optionalKey(Ids.UnitId),
});

const checksOf = ({ projectId, buildId, deployOf }: typeof Props.Type) =>
  ({
    build: { action: "build.create", targets: { project: projectId } },
    cancel:
      deployOf === undefined
        ? ({ action: "build.cancel", targets: { project: projectId, resource: buildId } } as const)
        : ({ action: "power.update", targets: { unit: deployOf } } as const),
    create: { action: "unit.create", targets: { project: projectId } },
    custom: { action: "unit.custom", targets: { project: projectId } },
  }) as const;

const Details = (h: H, build: Builds.Build, open: boolean) => {
  const args = Object.entries(build.args);
  const path = dockerfileLabel(build);
  const summary = [
    build.state === "succeeded" && !build.imageAvailable
      ? "Image pruned"
      : build.imageBytes === null
        ? ""
        : Bytes.format(build.imageBytes),
    path === "Dockerfile" ? "" : path,
    args.length === 0 ? "" : `${args.length} argument${args.length === 1 ? "" : "s"}`,
  ]
    .filter(Str.isNonEmpty)
    .join(", ");
  const copied = (term: string, what: string, text: string) => [
    h.dt.key(`${what}-term`).class("text-muted-foreground").children(term),
    h.dd
      .key(what)
      .class("min-w-0")
      .children(PlainValue(h, { key: what, props: { text, what } })),
  ];
  return Fold(h, {
    key: "details",
    open,
    onToggle: (next) => BuildLogMessage.ToggledDetails({ open: next }),
    root: h.div.class("text-xs"),
    head: (trigger) => [
      trigger(
        PlainButton(h).class(
          "group flex w-full items-center gap-1 rounded py-1 font-medium text-muted-foreground focus-ring hover:text-foreground pointer-coarse:min-h-11",
        ),
      ).children(
        Icon(
          h,
          "chevronRight",
          "size-3.5 duration-200 ease-panel group-data-[panel-open]:rotate-90 motion-safe:transition-transform",
        ),
        h.span.class("shrink-0").children("Build details"),
        h.span.class("ml-1 truncate font-normal").children(summary),
      ),
    ],
    children: [
      h.dl
        .key("facts")
        .class("mt-1 grid grid-cols-build-details items-baseline gap-x-3 gap-y-1")
        .children(
          build.repository === null ? null : copied("Repository", "Repository", build.repository),
          build.ref === null ? null : copied("Git ref", "Git ref", build.ref),
          build.commit === null ? null : copied("Commit", "Commit", build.commit),
          build.dockerfileContent === null
            ? copied("Dockerfile", "Dockerfile path", path)
            : [
                h.dt.key("content-term").class("text-muted-foreground").children("Dockerfile"),
                h.dd
                  .key("content")
                  .class("min-w-0")
                  .children(
                    h.pre
                      .class("max-h-60 overflow-auto rounded font-mono focus-ring")
                      .attrs({ tabindex: "0", "aria-label": "Dockerfile" })
                      .children(build.dockerfileContent),
                  ),
              ],
          build.imageBytes === null
            ? null
            : h.dt.key("image-term").class("text-muted-foreground").children("Image"),
          build.imageBytes === null
            ? null
            : h.dd
                .key("image")
                .children(
                  DataSize(h, { key: "image", bytes: build.imageBytes }),
                  build.imageAvailable ? null : " (pruned)",
                ),
        ),
      args.length === 0
        ? null
        : h.dl
            .key("args")
            .class("mt-2 flex flex-wrap gap-1.5")
            .attr("aria-label", "Build arguments")
            .children(
              args.map(([name, { secret, value }]) =>
                h.div
                  .key(name)
                  .class(
                    "flex max-w-full flex-wrap items-center rounded-md border px-1.5 py-0.5 font-mono wrap-anywhere",
                  )
                  .children(
                    h.dt(name),
                    secret
                      ? h.dd
                          .class("ml-1.5 font-sans")
                          .children(Badge(h, { variant: "outline", size: "sm" }).children("Secret"))
                      : h.dd.class("text-muted-foreground").children(`=${value ?? ""}`),
                  ),
              ),
            ),
    ],
  });
};

const ErrorDetail = (h: H, error: string, failed: boolean, open: boolean) => {
  const summary = failureReason(error);
  const message = plainOutput(error).trim();
  const mark = (look: string) => (failed ? Icon(h, "alert", look) : null);
  return h.div
    .key("error")
    .class(
      cn(
        "border-t px-4 text-xs wrap-anywhere",
        failed ? "bg-destructive/5 text-destructive-foreground" : "text-muted-foreground",
      ),
    )
    .children(
      message === summary
        ? h.p
            .class("flex items-start gap-2 py-2")
            .children(mark("mt-0.5 size-3.5 shrink-0"), h.span(summary))
        : Fold(h, {
            key: "error",
            open,
            onToggle: (next) => BuildLogMessage.ToggledError({ open: next }),
            root: h.div.class("min-w-0"),
            head: (trigger) => [
              trigger(
                PlainButton(h).class(
                  "group flex min-h-8 w-full items-center gap-2 rounded py-1.5 text-left focus-ring pointer-coarse:min-h-11",
                ),
              ).children(
                mark("size-3.5 shrink-0"),
                h.span.class("line-clamp-2 flex-1").children(summary),
                FoldGlyph(h, "size-4"),
              ),
            ],
            children: [
              h.pre.class("pb-2 font-mono whitespace-pre-wrap text-foreground").children(message),
            ],
          }),
    );
};

export const BuildLogSheet = Html.component({
  name: "BuildLogSheet",
  props: Props,
  model: Schema.Struct({
    asking: Schema.Boolean,
    cancelling: Schema.Boolean,
    cancelled: Schema.Boolean,
    rebuilding: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    details: Schema.Boolean,
    error: Schema.Boolean,
  }),
  message: BuildLogMessage,
  events: BuildLogEvents,
  queries: {
    build: { query: GetBuild, args: ({ props }) => ({ params: { buildId: props.buildId } }) },
    access: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: Object.values(checksOf(props)) }),
    },
  },
}).make({
  init: () => ({
    asking: false,
    cancelling: false,
    cancelled: false,
    rebuilding: false,
    problem: null,
    details: false,
    error: false,
  }),
  update: {
    ClickedClose: ($) => $.emit(BuildLogEvents.Closed()),
    ClickedCancelBuild: ($) => $.evolve({ asking: true, problem: null }),
    ClickedKeepBuild: ($) => $.evolve({ asking: false, problem: null }),
    ConfirmedCancelBuild: ($) => {
      const operationId = retainedQueryValue($.queries.build)?.build.operationId;
      if ($.model.cancelling || operationId === undefined) return $.model;
      const settled = {
        onSuccess: () => BuildLogMessage.SucceededCancel(),
        onFailure: (error: unknown) => BuildLogMessage.FailedCancel({ problem: problemOf(error) }),
      };
      return $.evolve({ cancelling: true, problem: null }).run(
        $.props.deployOf === undefined
          ? CancelBuild.make({ params: { buildId: $.props.buildId } }).pipe(Command.match(settled))
          : CancelDeploy.make({ params: { operationId } }).pipe(Command.match(settled)),
      );
    },
    SucceededCancel: ($) => $.evolve({ asking: false, cancelling: false, cancelled: true }),
    FailedCancel: ($, { problem }) => $.evolve({ cancelling: false, problem }),
    ClickedRebuild: ($, { build }) =>
      $.model.rebuilding || !isGitBuild(build)
        ? $.model
        : $.evolve({ rebuilding: true }).run(
            StartBuild.make({
              projectId: $.props.projectId,
              build: Redacted.make(rebuildOf(build)),
            }).pipe(
              Command.match({
                onSuccess: ({ buildId }) => BuildLogMessage.SucceededRebuild({ buildId }),
                onFailure: (problem) => BuildLogMessage.FailedRebuild({ problem }),
              }),
            ),
          ),
    SucceededRebuild: ($, { buildId }) =>
      $.evolve({ rebuilding: false })
        .send(ToastProvider, notice("success", "Rebuild started"))
        .emit(BuildLogEvents.Rebuilt({ buildId })),
    FailedRebuild: ($, { problem }) =>
      $.evolve({ rebuilding: false }).send(
        ToastProvider,
        failureNotice("Could not start the build", problem),
      ),
    ClickedNewServer: ($) =>
      $.run(
        OpenPath.make({
          to: paths.newServer(
            $.props.projectId,
            ServerOrigin.Build({ buildId: $.props.buildId }),
            $.props.orgId,
          ),
        }).pipe(Command.asNoop),
      ),
    ToggledDetails: ($, { open }) => $.evolve({ details: open }),
    ToggledError: ($, { open }) => $.evolve({ error: open }),
  },
  view: (h, model) => {
    const { projectId, orgId, buildId, open, deployOf } = h.props;
    const read = h.queries.build;
    const build = AsyncResult.isSuccess(read)
      ? read.value.build
      : (retainedQueryValue(read)?.build ?? null);
    const status = AsyncResult.isFailure(read) ? problemOf(read.cause).status : null;
    const gone = status === 403 || status === 404;
    const checks = checksOf(h.props);
    const gate = (check: (typeof checks)[keyof typeof checks]) => gateOf(h.queries.access, check);

    const about = (of: Builds.Build) =>
      h.div
        .key("about")
        .class("max-h-2/5 shrink-0 overflow-y-auto border-b")
        .children(
          h.div.class("flex flex-col gap-1 px-4 pb-2").children(
            h.div
              .class("flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground")
              .children(
                of.ref === null
                  ? null
                  : h.span
                      .key("ref")
                      .class("inline-flex max-w-full min-w-0 items-center gap-1.5 font-mono")
                      .children(
                        Icon(h, "git", "size-3.5 shrink-0"),
                        h.span.class("truncate").children(of.ref),
                      ),
                of.commit === null
                  ? null
                  : h.span.class("font-mono").children(shortCommit(of.commit)),
                h.span
                  .class("inline-flex items-center gap-3")
                  .children(
                    h.span.children(
                      "Started ",
                      RelativeTime(h, { key: "started", props: { at: of.createdAt } }),
                    ),
                    BuildDuration(h, { key: "took", props: { build: of } }),
                  ),
              ),
            Details(h, of, model.details),
            of.state === "needs_attention"
              ? h.div.key("attention").children(
                  Callout(h, {
                    tone: "warning",
                    title: "This build needs attention",
                    children: ["Retry or abandon it in Activity."],
                    actions: [
                      Link(h, paths.project(projectId, "history", orgId))
                        .class(buttonLook({ size: "sm" }))
                        .children("Open activity"),
                    ],
                  }),
                )
              : null,
          ),
          of.error === null ? null : ErrorDetail(h, of.error, of.state === "failed", model.error),
        );

    const actions = (of: Builds.Build) =>
      isActiveBuild(of.state)
        ? [
            GatedButton(h, {
              key: "cancel",
              props: {
                label: model.cancelled ? "Cancelling…" : "Cancel build",
                icon: "stop",
                size: "sm",
                variant: "destructive",
                gate: gate(checks.cancel),
                disabled: model.cancelled,
                loading: model.cancelling,
                opensDialog: true,
              },
              onEmit: { Pressed: () => BuildLogMessage.ClickedCancelBuild() },
            }),
          ]
        : deployOf !== undefined
          ? []
          : [
              !isGitBuild(of)
                ? null
                : GatedButton(h, {
                    key: "rebuild",
                    props: {
                      label: "Rebuild",
                      icon: "refresh",
                      size: "sm",
                      tip:
                        Object.keys(of.args).length === 0
                          ? "Rebuilds from the same ref."
                          : "Rebuilds from the same ref and build arguments, including secrets.",
                      gate: gate(checks.build),
                      loading: model.rebuilding,
                    },
                    onEmit: { Pressed: () => BuildLogMessage.ClickedRebuild({ build: of }) },
                  }),
              isDeployableBuild(of)
                ? GatedButton(h, {
                    key: "new-server",
                    props: {
                      label: "New server",
                      icon: "server",
                      size: "sm",
                      variant: "default",
                      gate: bothOf(gate(checks.create), gate(checks.custom)),
                    },
                    onEmit: { Pressed: () => BuildLogMessage.ClickedNewServer() },
                  })
                : null,
            ];

    return h.div.class("contents").children(
      Dialog(h, {
        key: "sheet",
        side: "log",
        open,
        title: build === null ? "Build" : buildName(build),
        status:
          build === null
            ? []
            : [
                Badge(h, {
                  variant: BUILD_STATES[build.state].variant,
                  className: "shrink-0",
                }).children(
                  h.span
                    .attr("aria-hidden", "true")
                    .children(BuildWord(h, { key: "word", props: { build, steady: true } })),
                  h.span
                    .class("sr-only")
                    .attr("role", "status")
                    .children(BUILD_STATES[build.state].label),
                ),
              ],
        onClose: BuildLogMessage.ClickedClose(),
        body: () =>
          build === null
            ? [
                h.div
                  .key("reading")
                  .class("grid flex-1 place-items-center p-4")
                  .children(
                    AsyncResult.isFailure(read)
                      ? ProblemBanner(h, {
                          title: gone
                            ? "This build is gone, or no longer yours to see."
                            : "Could not load this build",
                          error: read.cause,
                        })
                      : Spinner(h),
                  ),
              ]
            : [
                about(build),
                BuildOutput(h, {
                  key: "output",
                  props: { buildId, live: isActiveBuild(build.state) },
                }),
              ],
        footer: () => (build === null || gone ? [] : actions(build)),
      }),
      ConfirmDialog(h, {
        key: "cancel",
        props: {
          open: model.asking,
          title: "Cancel this build?",
          description: `This stops the build of ${build === null ? "this image" : buildLabel(build)}. ${deployOf === undefined ? "You’ll need to rebuild to try again." : "The server keeps the image it has."}`,
          confirmLabel: "Cancel build",
          cancelLabel: "Keep build",
          confirmDisabled: !gate(checks.cancel).allowed,
          pending: model.cancelling,
          problem: model.problem,
        },
        onEmit: {
          Confirmed: () => BuildLogMessage.ConfirmedCancelBuild(),
          Closed: () => BuildLogMessage.ClickedKeepBuild(),
        },
      }),
    );
  },
});
