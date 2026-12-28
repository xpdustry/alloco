import { Catalog, type Ids } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, GetProject } from "../api/sharedQueries.ts";
import { COLOURS } from "../ui/accent.ts";
import { Button } from "../ui/Button.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { FilterField } from "../ui/FilterField.ts";
import { formDraft, heldOf, openProblem } from "../ui/formDraft.ts";
import { ICON_FACE, IconRadio } from "../ui/IconRadio.ts";
import { Glyph } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { CodedProblem, codedProblemOf } from "../ui/problem.ts";
import { accessGate } from "./decisionGates.ts";
import { InlineNote, TextInputField } from "./formFields.ts";
import { ProjectTile, searchGlyphs, suggestedLook } from "./projectGlyphs.ts";
import { projectsRecipesLayer, UpdateProject } from "./projectsRecipesApi.ts";

const Draft = Schema.Struct({
  name: Schema.String,
  look: Schema.NullOr(Schema.toType(Catalog.ProjectLook)),
});
type Draft = typeof Draft.Type;

const Project = Schema.toType(Catalog.Project);

const CustomizeMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedName: { name: Schema.String },
  PickedColour: { color: Schema.String },
  PickedIcon: { icon: Schema.String },
  UpdatedSearch: { search: Schema.String },
  ClickedResetLook: {},
  Submitted: {},
  Saved: { name: Schema.String },
  FailedSave: { problem: CodedProblem },
  Closed: {},
});
type CustomizeMessage = typeof CustomizeMessage.Type;

const CustomizeEvents = UiSchema.TaggedEnum({ Closed: {} });

const draftOf = ({ name, look }: Catalog.Project): Draft => ({ name, look });

const form = formDraft({
  nameOf: ({ name }: Catalog.Project) => name,
  seed: draftOf,
  words: { name: "the name", look: "the look" },
});

const lookIn = (id: Ids.ProjectId, { name, look }: Draft) => look ?? suggestedLook(id, name.trim());

const CustomizeNoDeps = Html.component({
  name: "CustomizeProjectDialog",
  props: Schema.Struct({ open: Schema.Boolean, project: Project }),
  model: Schema.Struct({
    edit: heldOf(Project, Draft),
    search: Schema.String,
    saving: Schema.Boolean,
    problem: Schema.NullOr(CodedProblem),
  }),
  message: CustomizeMessage,
  events: CustomizeEvents,
  queries: {
    project: {
      query: GetProject,
      args: ({ props }) => (props.open ? { params: { projectId: props.project.id } } : undefined),
    },
    access: {
      query: CheckAccess,
      args: ({ props }) =>
        props.open
          ? {
              checks: [
                { action: "project.update", targets: { project: props.project.id } } as const,
              ],
            }
          : undefined,
    },
  },
}).make({
  init: ($) => ({
    edit: form.start($.props.project),
    search: "",
    saving: false,
    problem: null,
  }),
  onPropsChange: ({ open }, previous) =>
    open && !previous.open ? CustomizeMessage.Opened() : undefined,
  update: ($, message) => {
    const held = form.current(
      $.model.edit,
      retainedQueryValue($.queries.project)?.project ?? $.model.edit.base,
      $.model.saving,
    );
    const { base, draft } = held;
    const edit = (fields: Partial<Draft>) =>
      $.evolve({ edit: { ...held, draft: { ...draft, ...fields } }, problem: null });
    return CustomizeMessage.match(message, {
      Opened: () =>
        $.set({ edit: form.start($.props.project), search: "", saving: false, problem: null }),
      UpdatedName: ({ name }) => edit({ name }),
      PickedColour: ({ color }) => edit({ look: { ...lookIn(base.id, draft), color } }),
      PickedIcon: ({ icon }) => edit({ look: { ...lookIn(base.id, draft), icon } }),
      ClickedResetLook: () => edit({ look: null }),
      UpdatedSearch: ({ search }) => $.evolve({ search }),
      Submitted: () => {
        const name = draft.name.trim();
        if ($.model.saving || name === "") return $.model;
        if (Equal.equals({ ...draft, name }, draftOf(base)))
          return $.emit(CustomizeEvents.Closed());
        return $.evolve({ edit: { ...held, notice: null }, saving: true, problem: null }).run(
          UpdateProject.make({
            projectId: base.id,
            orgId: base.organisationId,
            revision: base.revision,
            look: draft.look,
            name,
          }).pipe(
            Command.match({
              onSuccess: () => CustomizeMessage.Saved({ name }),
              onFailure: (error) => CustomizeMessage.FailedSave({ problem: codedProblemOf(error) }),
            }),
          ),
        );
      },
      Saved: ({ name }) =>
        $.evolve({ saving: false })
          .send(ToastProvider, notice("success", `${name} saved`))
          .emit(CustomizeEvents.Closed()),
      FailedSave: ({ problem }) => $.evolve({ saving: false, problem }),
      Closed: () => $.emit(CustomizeEvents.Closed()),
    });
  },
  view: (h, { edit, search, saving, problem: refused }) => {
    const live = retainedQueryValue(h.queries.project)?.project ?? edit.base;
    const { base, draft, notice: said } = form.current(edit, live, saving);
    const problem = openProblem(refused, said !== null);
    const gate = accessGate(h.queries.access, 0);
    const locked = !gate.allowed || saving;
    const look = lookIn(base.id, draft);
    const name = draft.name.trim();
    const found = searchGlyphs(search);
    return Dialog(h, {
      key: "customize",
      open: h.props.open,
      title: `Customize ${base.name}`,
      description: "Changes apply for everyone in this project.",
      dismissible: !saving,
      onClose: CustomizeMessage.Closed(),
      body: () => [
        h.div.class("flex flex-col gap-4").children(
          h.form
            .id(h.id("form"))
            .class("grid gap-4")
            .on("submit", CustomizeMessage.Submitted(), { preventDefault: true })
            .children(
              h.div.class("flex min-w-0 items-end gap-3").children(
                ProjectTile(h, { ...base, look }, "size-9"),
                TextInputField(h, {
                  key: "name",
                  label: "Name",
                  value: draft.name,
                  disabled: locked,
                  className: "flex-1",
                  onUpdate: (next) => CustomizeMessage.UpdatedName({ name: next }),
                }),
              ),
              gate.reason === null ? null : InlineNote(h, "info", [h.p(gate.reason)]),
              said === null
                ? null
                : Callout(h, {
                    tone: "warning",
                    title: said.title,
                    children: [h.p(said.detail)],
                  }),
              problem === null ? null : ProblemBanner(h, { error: problem }),
            ),
          h.fieldset
            .class("flex min-w-0 flex-col gap-3")
            .disabled(locked)
            .children(
              h.div.class("flex flex-col gap-2").children(
                h.span.id(h.id("colour")).class("text-xs text-muted-foreground").children("Colour"),
                h.div
                  .class(
                    "grid grid-cols-8 justify-items-center gap-y-1 px-1 py-1 sm:gap-1 sm:not-pointer-coarse:grid-cols-16",
                  )
                  .attrs({ role: "radiogroup", "aria-labelledby": h.id("colour") })
                  .children(
                    COLOURS.map(({ id, label, accent }) =>
                      IconRadio(h, {
                        key: id,
                        group: h.id("colours"),
                        label,
                        checked: look.color === id,
                        disabled: locked,
                        className:
                          "relative grid h-6 w-full place-items-center pointer-coarse:h-11",
                        onPick: CustomizeMessage.PickedColour({ color: id }),
                        face: [
                          h.span.class(
                            cn(
                              "block size-6 cursor-pointer rounded-full bg-current ring-offset-2 ring-offset-background peer-checked:ring-2 peer-checked:ring-foreground peer-focus-visible:outline-3 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-ring/35",
                              accent ?? "text-stone-300",
                            ),
                          ),
                        ],
                      }),
                    ),
                  ),
              ),
              FilterField(h, {
                label: "Search icons",
                value: search,
                onUpdate: (next) => CustomizeMessage.UpdatedSearch({ search: next }),
              }),
              found.length === 0
                ? h.p
                    .key("none")
                    .class("py-2 text-sm wrap-anywhere text-muted-foreground")
                    .attr("role", "status")
                    .children(`No icons match "${search.trim()}".`)
                : h.div
                    .key("icons")
                    .class(
                      "grid grid-cols-5 gap-1 p-1 min-[360px]:grid-cols-6 min-[420px]:grid-cols-8",
                    )
                    .attrs({ role: "radiogroup", "aria-label": "Icon" })
                    .children(
                      found.map(({ id, node }) =>
                        IconRadio(h, {
                          key: id,
                          group: h.id("icons"),
                          label: id.charAt(0).toUpperCase() + id.slice(1),
                          checked: look.icon === id,
                          disabled: locked,
                          className: "relative h-9 w-full pointer-coarse:h-11",
                          onPick: CustomizeMessage.PickedIcon({ icon: id }),
                          face: [h.span.class(ICON_FACE).children(Glyph(h, node))],
                        }),
                      ),
                    ),
            ),
        ),
      ],
      footer: (dialog) => [
        Button(h, {
          variant: "ghost",
          className: "mr-auto",
          disabled: locked,
          onPress: CustomizeMessage.ClickedResetLook(),
          children: ["Reset look"],
        }),
        DialogCancel(h, dialog, { disabled: saving }),
        Button(h, {
          variant: "default",
          type: "submit",
          form: h.id("form"),
          loading: saving,
          disabled: locked || name === "",
          children: ["Save"],
        }),
      ],
    });
  },
});

export const CustomizeProjectDialog = CustomizeNoDeps.pipe(
  Component.provide([projectsRecipesLayer, GetProject.layerLive, CheckAccess.layerLive]),
);
