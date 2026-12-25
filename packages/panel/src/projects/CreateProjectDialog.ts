import { Catalog, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { OpenPath } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { TextInputField } from "./formFields.ts";
import { CreateProject, projectsRecipesLayer } from "./projectsRecipesApi.ts";

const CreateProjectMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedName: { name: Schema.String },
  Submitted: {},
  Succeeded: { project: Schema.toType(Catalog.Project) },
  Failed: { problem: Problem },
  ClickedClose: {},
});

const CreateProjectEvents = UiSchema.TaggedEnum({ Closed: {} });

const SHARING =
  "Servers in a project share its variables and private network: give friends' servers their own project.";

const isProjectName = Schema.is(Catalog.ProjectCreate);

const CreateProjectDialogNoDeps = Html.component({
  name: "CreateProjectDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    orgId: Ids.OrgId,
    /** Continues to a first server, for an organisation without a project to put one in. */
    forServer: Schema.Boolean,
  }),
  model: Schema.Struct({
    name: Schema.String,
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: CreateProjectMessage,
  events: CreateProjectEvents,
}).make({
  init: () => ({ name: "", pending: false, problem: null }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? CreateProjectMessage.Opened() : undefined,
  update: {
    Opened: () => ({ name: "", pending: false, problem: null }),
    UpdatedName: ($, { name }) => $.evolve({ name, problem: null }),
    Submitted: ($) => {
      const { orgId } = $.props;
      const name = $.model.name.trim();
      return $.model.pending || !isProjectName({ name })
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            CreateProject.make({ params: { orgId }, payload: { name } }).pipe(
              Command.match({
                onSuccess: (project) => CreateProjectMessage.Succeeded({ project }),
                onFailure: (error) => CreateProjectMessage.Failed({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    Succeeded: ($, { project }) =>
      $.evolve({ pending: false })
        .send(ToastProvider, notice("success", `${project.name} created`))
        .emit(CreateProjectEvents.Closed())
        .run(
          OpenPath.make({
            to: $.props.forServer
              ? paths.newServer(project.id, undefined, project.organisationId)
              : paths.project(project.id, "servers", project.organisationId),
          }).pipe(Command.asNoop),
        ),
    Failed: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClickedClose: ($) => $.emit(CreateProjectEvents.Closed()),
  },
  view: (h, model) => {
    const { open, forServer } = h.props;
    const name = model.name.trim();
    return Dialog(h, {
      open,
      title: forServer ? "Name your first project" : "New project",
      description: forServer
        ? `Servers live in projects, which group servers that work together. ${SHARING} You can rename it later.`
        : SHARING,
      dismissible: !model.pending,
      closeLabel: "Cancel",
      onClose: CreateProjectMessage.ClickedClose(),
      body: (dialog) => [
        h.form
          .class("grid gap-4")
          .id(h.id("form"))
          .on("submit", CreateProjectMessage.Submitted(), { preventDefault: true })
          .children(
            TextInputField(h, {
              key: "name",
              label: "Name",
              value: model.name,
              disabled: model.pending,
              error:
                name !== "" && !isProjectName({ name })
                  ? "Project names can be at most 64 characters."
                  : null,
              onUpdate: (next) => CreateProjectMessage.UpdatedName({ name: next }),
              focus: (input) => dialog.initialFocus(input),
            }),
            model.problem === null ? null : ProblemBanner(h, { error: model.problem }),
          ),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog, { disabled: model.pending }),
        Button(h, {
          variant: "default",
          type: "submit",
          form: h.id("form"),
          loading: model.pending,
          disabled: !isProjectName({ name }),
          children: [forServer ? "Create project and continue" : "Create project"],
        }),
      ],
    });
  },
});

export const CreateProjectDialog = CreateProjectDialogNoDeps.pipe(
  Component.provide(projectsRecipesLayer),
);
