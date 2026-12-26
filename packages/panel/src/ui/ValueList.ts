import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { Input } from "effect/ui/kit";

import { Button } from "./Button.ts";
import { cn } from "./cn.ts";
import { FIELD_LABEL } from "./FormField.ts";
import { Glide } from "./Glide.ts";
import { Icon } from "./Icons.ts";
import { RemoveButton } from "./RemoveButton.ts";
import { INPUT } from "./TextField.ts";
import { limitText, splitLines, splitValues } from "./valueRows.ts";

const RowInput = Html.ref("ValueListRow", "input");

const Message = UiSchema.TaggedEnum({
  Typed: { index: Schema.Int, value: Schema.String },
  Pasted: { index: Schema.Int, values: Schema.Array(Schema.String) },
  ClickedAdd: {},
  Removed: { index: Schema.Int, focus: Schema.Int },
  Focused: {},
});

const Events = UiSchema.TaggedEnum({ Changed: { values: Schema.Array(Schema.String) } });

const shownRows = (values: ReadonlyArray<string>) => (values.length === 0 ? [""] : values);

const focusRow = (index: number, preventScroll = false) =>
  HtmlCommand.focus(RowInput.at(`${index}`), () => Message.Focused(), { preventScroll });

export const ValueList = Html.component({
  name: "ValueList",
  props: Schema.Struct({
    label: Schema.String,
    noun: Schema.String,
    values: Schema.Array(Schema.String),
    problems: Schema.Array(Schema.NullOr(Schema.String)),
    max: Schema.optionalKey(Schema.Int),
    placeholder: Schema.optionalKey(Schema.String),
    hint: Schema.optionalKey(Schema.String),
    disabled: Schema.optionalKey(Schema.Boolean),
    unlabelled: Schema.optionalKey(Schema.Boolean),
    /** Any text is a value, with its spaces and commas. */
    exact: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({}),
  message: Message,
  events: Events,
}).make({
  init: () => ({}),
  update: {
    Typed: ($, { index, value }) =>
      $.emit(
        Events.Changed({
          values: shownRows($.props.values).map((each, at) => (at === index ? value : each)),
        }),
      ),
    Pasted: ($, { index, values }) => {
      const rows = shownRows($.props.values);
      const kept = Str.isEmpty((rows[index] ?? "").trim()) ? index : index + 1;
      return $.emit(
        Events.Changed({ values: [...rows.slice(0, kept), ...values, ...rows.slice(index + 1)] }),
      ).run(focusRow(kept + values.length - 1));
    },
    ClickedAdd: ($) => {
      const rows = shownRows($.props.values);
      const empty = rows.findIndex((row) => Str.isEmpty(row.trim()));
      return empty === -1
        ? $.emit(Events.Changed({ values: [...rows, ""] })).run(focusRow(rows.length, true))
        : $.run(focusRow(empty));
    },
    Removed: ($, { index, focus }) =>
      $.emit(
        Events.Changed({ values: shownRows($.props.values).filter((_, at) => at !== index) }),
      ).run(focusRow(focus)),
    Focused: ($) => $.model,
  },
  view: (h) => {
    const {
      label,
      noun,
      values,
      problems,
      max,
      placeholder,
      hint,
      disabled = false,
      exact = false,
    } = h.props;
    const rows = shownRows(values);
    const full = max !== undefined && rows.length >= max;
    const hintId = h.id("hint");
    const removed = (index: number) =>
      Message.Removed({ index, focus: Math.max(0, Math.min(index, rows.length - 2)) });
    return h.div.class("flex w-full min-w-0 flex-col items-start gap-2").children(
      h.props.unlabelled === true
        ? null
        : h.span.class(FIELD_LABEL).attr("aria-hidden", "true").children(label),
      Glide(h, {
        className: "w-full",
        content: h.ul.class("flex min-w-0 flex-col gap-2").attr("aria-label", label),
        rows: true,
        children: rows.map((value, index) => {
          const problem = problems[index] ?? null;
          const problemId = h.id(`problem-${index}`);
          const empty = Str.isEmpty(exact ? value : value.trim());
          return h.li
            .key(`${index}`)
            .class("flex min-w-0 items-start gap-1")
            .children(
              h.div.class("flex min-w-0 flex-1 flex-col gap-1").children(
                Input(h, {
                  element: h.input
                    .ref(RowInput.at(`${index}`))
                    .class(cn(INPUT, "font-mono"))
                    .attrs({
                      type: "text",
                      autocomplete: "off",
                      autocapitalize: "none",
                      autocorrect: "off",
                      spellcheck: "false",
                      placeholder,
                      "aria-label": `${Str.capitalize(noun)} ${index + 1}`,
                      "aria-invalid": problem === null ? undefined : "true",
                      "aria-describedby":
                        problem === null ? (hint === undefined ? undefined : hintId) : problemId,
                    })
                    .on(
                      "keydown",
                      ({ key, repeat }) =>
                        key === "Backspace" && !repeat && empty && rows.length > 1
                          ? Message.Removed({ index, focus: Math.max(0, index - 1) })
                          : undefined,
                      { preventDefault: true },
                    )
                    .on(
                      "paste",
                      ({ text }) => {
                        const pasted = exact ? splitLines(text) : splitValues(text);
                        return pasted.length > 1
                          ? Message.Pasted({ index, values: pasted })
                          : undefined;
                      },
                      { preventDefault: true },
                    ),
                  props: { disabled: disabled, value },
                  onUpdate: ({ value: typed }) => Message.Typed({ index, value: typed }),
                }),
                problem === null
                  ? null
                  : h.p
                      .id(problemId)
                      .class("text-xs wrap-anywhere text-destructive")
                      .children(problem),
              ),
              h.span.class("flex h-8 shrink-0 items-center pointer-coarse:h-11").children(
                RemoveButton(h, {
                  key: `remove:${index}`,
                  label: `Remove ${noun} ${index + 1}`,
                  disabled: disabled || (rows.length === 1 && empty),
                  onPress: removed(index),
                }),
              ),
            );
        }),
      }),
      h.div.class("flex flex-wrap items-center gap-x-3 gap-y-1").children(
        Button(h, {
          size: "sm",
          className: "[&_svg]:size-4",
          disabled: disabled || full,
          reveals: true,
          onPress: Message.ClickedAdd(),
          children: [Icon(h, "plus"), `Add ${noun}`],
        }),
        full && max !== undefined
          ? h.p.class("text-xs text-muted-foreground").children(limitText(noun, max))
          : null,
      ),
      hint === undefined
        ? null
        : h.p.id(hintId).class("text-xs text-pretty text-muted-foreground").children(hint),
    );
  },
});
