import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ResourceSlider } from "../../ui/ResourceSlider.ts";
import { BUDGET_FIELDS, BudgetDraft, budgetFieldError, STARTING_AMOUNTS } from "./budgetDraft.ts";

const Key = Schema.Literals(["cpuMillis", "memoryMiB", "diskMiB"]);

const BudgetFieldsMessage = UiSchema.TaggedEnum({
  Changed: { key: Key, amount: Schema.String },
  ToggledUnlimited: { key: Key, unlimited: Schema.Boolean },
});
const Message = BudgetFieldsMessage;
type Message = typeof Message.Type;

const BudgetFieldsEvents = UiSchema.TaggedEnum({ Changed: { draft: BudgetDraft } });

export const BudgetFields = Html.component({
  name: "BudgetFields",
  props: Schema.Struct({ draft: BudgetDraft, disabled: Schema.optionalKey(Schema.Boolean) }),
  model: Schema.Struct({ previous: Schema.Record(Key, Schema.String) }),
  message: Message,
  events: BudgetFieldsEvents,
}).make({
  init: () => ({ previous: { cpuMillis: "", memoryMiB: "", diskMiB: "" } }),
  update: {
    Changed: ($, { key, amount }) =>
      $.emit(BudgetFieldsEvents.Changed({ draft: { ...$.props.draft, [key]: amount } })),
    ToggledUnlimited: ($, { key, unlimited }) => {
      const typed = $.props.draft[key];
      return $.evolve({
        previous: (previous) =>
          unlimited && typed !== null ? { ...previous, [key]: typed } : previous,
      }).emit(
        BudgetFieldsEvents.Changed({
          draft: {
            ...$.props.draft,
            [key]: unlimited
              ? null
              : Str.isEmpty($.model.previous[key])
                ? STARTING_AMOUNTS[key]
                : $.model.previous[key],
          },
        }),
      );
    },
  },
  view: (h, { previous }) => {
    const { draft, disabled = false } = h.props;
    return h.div.attr("data-budget-fields", "").children(
      BUDGET_FIELDS.map(({ key, label, unit, stops }) => {
        const typed = draft[key];
        return ResourceSlider(h, {
          key,
          label,
          unit,
          stops,
          value: typed ?? previous[key],
          disabled,
          error: budgetFieldError(typed, key),
          unlimited: {
            on: typed === null,
            onToggle: (unlimited) => Message.ToggledUnlimited({ key, unlimited }),
          },
          onChange: (amount) => Message.Changed({ key, amount }),
        });
      }),
    );
  },
});
