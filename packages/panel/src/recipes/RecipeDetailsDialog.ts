import { Catalog } from "@alloco/contract";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { AskToLeave } from "../navigation/Navigation.ts";
import { TextInputField } from "../projects/formFields.ts";
import { UpdateRecipe } from "../projects/projectsRecipesApi.ts";
import { nextRowId } from "../projects/serverPortDraft.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { UnsavedGuard } from "../ui/UnsavedGuard.ts";

const GroupRow = Schema.Struct({ id: Schema.Finite, name: Schema.String, gid: Schema.String });
type GroupRow = typeof GroupRow.Type;

const RecipeDetailsMessage = UiSchema.TaggedEnum({
  UpdatedName: { name: Schema.String },
  ClickedAddGroup: {},
  ClickedRemoveGroup: { id: Schema.Finite },
  UpdatedGroupName: { id: Schema.Finite, name: Schema.String },
  UpdatedGroupId: { id: Schema.Finite, gid: Schema.String },
  Submitted: {},
  Saved: { recipe: Schema.toType(Catalog.Recipe) },
  Failed: { problem: Problem },
  ClickedClose: {},
  AnsweredClose: { leave: Schema.Boolean },
});

const RecipeDetailsEvents = UiSchema.TaggedEnum({
  Closed: {},
  Saved: { recipe: Schema.toType(Catalog.Recipe) },
});

const decodeGroup = Schema.decodeUnknownOption(Schema.toType(Catalog.ShareGroup));
const isRecipeName = Schema.is(Catalog.Recipe.fields.name);

const groupOf = ({ name, gid }: GroupRow) =>
  gid.trim() === "" ? Option.none() : decodeGroup({ name: name.trim(), gid: Number(gid) });

const groupProblem = (row: GroupRow) =>
  Option.isSome(groupOf(row))
    ? null
    : row.name.trim() === ""
      ? "Enter a name for this group."
      : "Enter a GID, a whole number of 1 or higher.";

const rowsOf = (recipe: Catalog.Recipe) =>
  recipe.shareGroups.map(({ name, gid }, index) => ({ id: index + 1, name, gid: `${gid}` }));

const isEdited = (
  recipe: Catalog.Recipe,
  { name, groups }: { readonly name: string; readonly groups: ReadonlyArray<GroupRow> },
) => {
  const saved = rowsOf(recipe);
  return (
    name !== recipe.name ||
    groups.length !== saved.length ||
    groups.some((row, index) => row.name !== saved[index]?.name || row.gid !== saved[index]?.gid)
  );
};

export const RecipeDetailsDialog = Html.component({
  name: "RecipeDetailsDialog",
  props: Schema.Struct({ recipe: Schema.toType(Catalog.Recipe) }),
  model: Schema.Struct({
    name: Schema.String,
    groups: Schema.Array(GroupRow),
    checked: Schema.Boolean,
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: RecipeDetailsMessage,
  events: RecipeDetailsEvents,
}).make({
  init: ({ props }) => ({
    name: props.recipe.name,
    groups: rowsOf(props.recipe),
    checked: false,
    pending: false,
    problem: null,
  }),
  update: ($, message) => {
    const { groups, name, pending } = $.model;
    const change = (id: number, fields: Partial<GroupRow>) =>
      $.evolve({ groups: groups.map((row) => (row.id === id ? { ...row, ...fields } : row)) });
    return RecipeDetailsMessage.match(message, {
      UpdatedName: ({ name: next }) => $.evolve({ name: next }),
      ClickedAddGroup: () =>
        $.evolve({ groups: [...groups, { id: nextRowId(groups), name: "", gid: "" }] }),
      ClickedRemoveGroup: ({ id }) => $.evolve({ groups: groups.filter((row) => row.id !== id) }),
      UpdatedGroupName: ({ id, name: next }) => change(id, { name: next }),
      UpdatedGroupId: ({ id, gid }) => change(id, { gid }),
      Submitted: () => {
        if (pending) return $.model;
        const shareGroups = groups.flatMap((row) => Option.toArray(groupOf(row)));
        if (!isRecipeName(name.trim()) || shareGroups.length < groups.length) {
          return $.evolve({ checked: true });
        }
        const { recipe } = $.props;
        return $.evolve({ pending: true, problem: null }).run(
          UpdateRecipe.make({
            recipeId: recipe.id,
            title: name.trim(),
            update: { name: name.trim(), shareGroups, revision: recipe.revision },
          }).pipe(
            Command.match({
              onSuccess: (saved) => RecipeDetailsMessage.Saved({ recipe: saved }),
              onFailure: (error) => RecipeDetailsMessage.Failed({ problem: problemOf(error) }),
            }),
          ),
        );
      },
      Saved: ({ recipe }) =>
        $.evolve({ pending: false, name: recipe.name, groups: rowsOf(recipe) })
          .send(ToastProvider, notice("success", `${recipe.name} saved`))
          .emit(RecipeDetailsEvents.Saved({ recipe })),
      Failed: ({ problem }) => $.evolve({ pending: false, problem }),
      ClickedClose: () =>
        isEdited($.props.recipe, $.model)
          ? $.run(
              AskToLeave.make().pipe(
                Command.map((leave) => RecipeDetailsMessage.AnsweredClose({ leave })),
              ),
            )
          : $.emit(RecipeDetailsEvents.Closed()),
      AnsweredClose: ({ leave }) => (leave ? $.emit(RecipeDetailsEvents.Closed()) : $.model),
    });
  },
  view: (h, model) => {
    const edited = isEdited(h.props.recipe, model);
    return h.div.class("contents").children(
      UnsavedGuard(h, {
        key: "guard",
        props: {
          unsaved: edited || model.pending ? h.props.recipe.name : null,
          saving: model.pending,
        },
      }),
      Dialog(h, {
        key: "details",
        open: true,
        title: `Edit ${h.props.recipe.name}`,
        description:
          "Changing the name or share groups does not modify the YAML or create a new revision.",
        dismissible: !model.pending,
        closeLabel: "Cancel",
        onClose: RecipeDetailsMessage.ClickedClose(),
        body: (dialog) => [
          h.form
            .class("flex min-w-0 flex-col gap-4")
            .id(h.id("form"))
            .on("submit", RecipeDetailsMessage.Submitted(), { preventDefault: true })
            .children(
              TextInputField(h, {
                key: "name",
                label: "Name",
                value: model.name,
                disabled: model.pending,
                error: isRecipeName(model.name.trim())
                  ? null
                  : model.name.trim() === ""
                    ? "Enter a name for this recipe."
                    : "Use a name of at most 64 characters.",
                onUpdate: (name) => RecipeDetailsMessage.UpdatedName({ name }),
                focus: (input) => dialog.initialFocus(input),
              }),
              h.div
                .class("flex min-w-0 flex-col gap-3")
                .attrs({ role: "group", "aria-label": "Share groups" })
                .children(
                  h.span.class("text-sm font-medium").children("Share groups"),
                  model.groups.length === 0
                    ? null
                    : h.ul.class("flex flex-col gap-3").children(
                        model.groups.map((row, index) => {
                          const problem = model.checked ? groupProblem(row) : null;
                          return h.li
                            .key(`group:${row.id}`)
                            .class("flex min-w-0 items-start gap-2")
                            .children(
                              TextInputField(h, {
                                key: `name-${index}`,
                                label: "Group name",
                                value: row.name,
                                disabled: model.pending,
                                error: problem,
                                onUpdate: (name) =>
                                  RecipeDetailsMessage.UpdatedGroupName({ id: row.id, name }),
                              }),
                              TextInputField(h, {
                                key: `gid-${index}`,
                                label: "GID",
                                inputmode: "numeric",
                                className: "max-w-28",
                                value: row.gid,
                                disabled: model.pending,
                                onUpdate: (gid) =>
                                  RecipeDetailsMessage.UpdatedGroupId({ id: row.id, gid }),
                              }),
                              Button(h, {
                                variant: "ghost",
                                size: "icon-sm",
                                className: "mt-7",
                                label: `Remove ${row.name.trim() === "" ? `group ${index + 1}` : row.name.trim()}`,
                                disabled: model.pending,
                                onPress: RecipeDetailsMessage.ClickedRemoveGroup({ id: row.id }),
                                children: [Icon(h, "trash")],
                              }),
                            );
                        }),
                      ),
                  Button(h, {
                    size: "sm",
                    className: "self-start",
                    disabled: model.pending,
                    onPress: RecipeDetailsMessage.ClickedAddGroup(),
                    children: [Icon(h, "plus"), "Add group"],
                  }),
                ),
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
            disabled: !edited,
            children: ["Save details"],
          }),
        ],
      }),
    );
  },
});
