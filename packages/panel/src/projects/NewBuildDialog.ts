import { Builds, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { AskToLeave } from "../navigation/Navigation.ts";
import { Button } from "../ui/Button.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { notice } from "../ui/notices.ts";
import { Problem } from "../ui/problem.ts";
import { UnsavedGuard } from "../ui/UnsavedGuard.ts";
import { BuildSourceForm } from "./BuildSourceForm.ts";
import { StartBuild } from "./projectsRecipesApi.ts";

const NewBuildMessage = UiSchema.TaggedEnum({
  EditedSource: { edited: Schema.Boolean, ready: Schema.Boolean },
  SubmittedSource: { build: Schema.Redacted(Schema.toType(Builds.BuildCreate)) },
  SucceededStart: { buildId: Ids.BuildId },
  LeftDialog: { buildId: Ids.BuildId },
  FailedStart: { problem: Problem },
  ClickedClose: {},
  AnsweredClose: { leave: Schema.Boolean },
});

const NewBuildEvents = UiSchema.TaggedEnum({
  Started: { buildId: Ids.BuildId },
  Closed: {},
});

export const NewBuildDialog = Html.component({
  name: "NewBuildDialog",
  props: Schema.Struct({
    projectId: Ids.ProjectId,
    orgId: Ids.OrgId,
    recent: Schema.Array(Schema.toType(Builds.Build)),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    edited: Schema.Boolean,
    ready: Schema.Boolean,
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: NewBuildMessage,
  events: NewBuildEvents,
}).make({
  init: () => ({ open: true, edited: false, ready: false, pending: false, problem: null }),
  update: {
    EditedSource: ($, { edited, ready }) => $.evolve({ edited, ready, problem: null }),
    SubmittedSource: ($, { build }) =>
      $.model.pending
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            StartBuild.make({ projectId: $.props.projectId, build }).pipe(
              Command.match({
                onSuccess: ({ buildId }) => NewBuildMessage.SucceededStart({ buildId }),
                onFailure: (problem) => NewBuildMessage.FailedStart({ problem }),
              }),
            ),
          ),
    SucceededStart: ($, { buildId }) =>
      $.evolve({ open: false, pending: false, edited: false })
        .send(ToastProvider, notice("success", "Build started"))
        .run(HtmlCommand.waitForPaint(() => NewBuildMessage.LeftDialog({ buildId }))),
    LeftDialog: ($, { buildId }) => $.emit(NewBuildEvents.Started({ buildId })),
    FailedStart: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClickedClose: ($) =>
      $.model.edited
        ? $.run(
            AskToLeave.make().pipe(
              Command.map((leave) => NewBuildMessage.AnsweredClose({ leave })),
            ),
          )
        : $.emit(NewBuildEvents.Closed()),
    AnsweredClose: ($, { leave }) => (leave ? $.emit(NewBuildEvents.Closed()) : $.model),
  },
  view: (h, model) =>
    h.div.class("contents").children(
      UnsavedGuard(h, {
        key: "guard",
        props: {
          unsaved: model.edited || model.pending ? "this build" : null,
          saving: model.pending,
        },
      }),
      Dialog(h, {
        key: "dialog",
        open: model.open,
        title: "New build",
        dismissible: !model.pending,
        onClose: NewBuildMessage.ClickedClose(),
        body: () => [
          BuildSourceForm(h, {
            key: "source",
            props: {
              orgId: h.props.orgId,
              formId: h.id("form"),
              recent: h.props.recent,
              pending: model.pending,
              problem: model.problem,
            },
            onEmit: {
              Edited: ({ edited, build }) =>
                NewBuildMessage.EditedSource({ edited, ready: build !== null }),
              Submitted: ({ build }) => NewBuildMessage.SubmittedSource({ build }),
            },
          }),
        ],
        footer: (dialog) => [
          DialogCancel(h, dialog, { disabled: model.pending }),
          Button(h, {
            variant: "default",
            type: "submit",
            form: h.id("form"),
            loading: model.pending,
            disabled: !model.ready,
            children: ["Start build"],
          }),
        ],
      }),
    ),
});
