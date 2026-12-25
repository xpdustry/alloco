import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { BudgetDraft, budgetOf, UNLIMITED_DRAFT } from "../account/shared/budgetDraft.ts";
import { BudgetFields } from "../account/shared/BudgetFields.ts";
import { FormDialog } from "../account/shared/FormDialog.ts";
import { FormField } from "../ui/FormField.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { CreateOrganisation } from "./orgCommands.ts";

const Model = Schema.Struct({
  name: Schema.String,
  budget: BudgetDraft,
  saving: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});
type Model = typeof Model.Type;

const NewOrganisationMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedName: { name: Schema.String },
  ChangedBudget: { budget: BudgetDraft },
  Submitted: {},
  SucceededCreate: { orgId: Ids.OrgId },
  FailedCreate: { problem: Problem },
  ClickedClose: {},
});
const Message = NewOrganisationMessage;
const Events = UiSchema.TaggedEnum({ Created: { orgId: Ids.OrgId }, Closed: {} });

const EMPTY: Model = {
  name: "",
  budget: UNLIMITED_DRAFT,
  saving: false,
  problem: null,
};

export const NewOrganisationDialog = Html.component({
  name: "NewOrganisationDialog",
  props: Schema.Struct({ open: Schema.Boolean }),
  model: Model,
  message: Message,
  events: Events,
}).make({
  init: () => EMPTY,
  onPropsChange: ({ open }, previous) => (open && !previous.open ? Message.Opened() : undefined),
  update: {
    Opened: ($) => $.set(EMPTY),
    UpdatedName: ($, { name }) => $.evolve({ name, problem: null }),
    ChangedBudget: ($, { budget }) => $.evolve({ budget, problem: null }),
    Submitted: ($) => {
      const name = $.model.name.trim();
      const budget = budgetOf($.model.budget);
      return $.model.saving || Str.isEmpty(name) || budget === null
        ? $.model
        : $.evolve({ saving: true, problem: null }).run(
            CreateOrganisation.make({ payload: { name, budget } }).pipe(
              Command.match({
                onSuccess: ({ id }) => Message.SucceededCreate({ orgId: id }),
                onFailure: (error) => Message.FailedCreate({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    SucceededCreate: ($, { orgId }) =>
      $.set(EMPTY)
        .send(ToastProvider, notice("success", "Organisation created"))
        .emit(Events.Created({ orgId })),
    FailedCreate: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.set(EMPTY).emit(Events.Closed()),
  },
  view: (h, model) => {
    const { name, budget, saving, problem } = model;
    return FormDialog(h, {
      key: "organisation",
      open: h.props.open,
      title: "New organisation",
      description:
        "All servers in this organisation share this resource budget. Leave a resource unlimited to rely on individual server and volume limits.",
      submitLabel: "Create organisation",
      saving,
      ready: Str.isNonEmpty(name.trim()) && budgetOf(budget) !== null,
      problem,
      on: {
        submit: Message.Submitted(),
        close: Message.ClickedClose(),
      },
      body: (dialog) => [
        FormField(h, {
          key: "name",
          label: "Name",
          value: name,
          placeholder: "acme",
          disabled: saving,
          onUpdate: (next) => Message.UpdatedName({ name: next }),
          decorate: (input) => dialog.initialFocus(input),
        }),
        BudgetFields(h, {
          key: "budget",
          props: { draft: budget, disabled: saving },
          onEmit: { Changed: ({ draft }) => Message.ChangedBudget({ budget: draft }) },
        }),
      ],
    });
  },
});
