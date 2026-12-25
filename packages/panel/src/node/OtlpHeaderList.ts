import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { Input } from "effect/ui/kit";

import { Button } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { RemoveButton } from "../ui/RemoveButton.ts";
import { INPUT } from "../ui/TextField.ts";
import { BLANK_PAIR, insertedIn, isBlankPair, pastedPairs } from "../ui/valueRows.ts";
import { headerProblems, splitHeaders } from "./nodeSettingsDraft.ts";

const NameInput = Html.ref("OtlpHeaderName", "input");
const ValueInput = Html.ref("OtlpHeaderValue", "input");

const Header = Schema.Struct({ name: Schema.String, value: Schema.String });
type Header = typeof Header.Type;

const OtlpHeaderMessage = UiSchema.TaggedEnum({
  TypedName: { index: Schema.Int, name: Schema.String },
  TypedValue: { index: Schema.Int, value: Schema.String },
  Pasted: { index: Schema.Int, text: Schema.String },
  ClickedShow: { index: Schema.Int },
  ClickedAdd: {},
  Removed: { index: Schema.Int },
  Focused: {},
});
const Message = OtlpHeaderMessage;

const Events = UiSchema.TaggedEnum({ Changed: { rows: Schema.Array(Header) } });

const shownRows = (rows: ReadonlyArray<Header>) => (rows.length === 0 ? [BLANK_PAIR] : rows);

const replaced = (rows: ReadonlyArray<Header>, index: number, by: ReadonlyArray<Header>) => [
  ...rows.slice(0, index),
  ...by,
  ...rows.slice(index + 1),
];

const focusName = (index: number) =>
  HtmlCommand.focus(NameInput.at(`${index}`), () => Message.Focused());

const focusValue = (index: number) =>
  HtmlCommand.focus(ValueInput.at(`${index}`), () => Message.Focused());

const PLAIN = {
  autocomplete: "off",
  autocapitalize: "none",
  autocorrect: "off",
  spellcheck: "false",
} as const;

export const OtlpHeaderList = Html.component({
  name: "OtlpHeaderList",
  props: Schema.Struct({
    label: Schema.String,
    rows: Schema.Array(Header),
    disabled: Schema.Boolean,
  }),
  model: Schema.Struct({ shown: Schema.Array(Schema.Int) }),
  message: Message,
  events: Events,
}).make({
  init: () => ({ shown: [] }),
  update: {
    TypedName: ($, { index, name }) => {
      const rows = shownRows($.props.rows);
      const row = rows[index] ?? BLANK_PAIR;
      const pairs = pastedPairs(row, insertedIn(row.name, name), splitHeaders, "=:");
      return pairs === null
        ? $.emit(Events.Changed({ rows: replaced(rows, index, [{ ...row, name }]) }))
        : $.set({ shown: [] })
            .emit(Events.Changed({ rows: replaced(rows, index, pairs) }))
            .run(focusValue(index + pairs.length - 1));
    },
    Pasted: ($, { index, text }) => {
      const rows = shownRows($.props.rows);
      const row = rows[index] ?? BLANK_PAIR;
      const pairs = pastedPairs(row, { before: row.name, text, after: "" }, splitHeaders, "=:");
      return pairs === null
        ? $.model
        : $.set({ shown: [] })
            .emit(Events.Changed({ rows: replaced(rows, index, pairs) }))
            .run(focusValue(index + pairs.length - 1));
    },
    TypedValue: ($, { index, value }) => {
      const rows = shownRows($.props.rows);
      const row = rows[index] ?? BLANK_PAIR;
      return $.emit(Events.Changed({ rows: replaced(rows, index, [{ ...row, value }]) }));
    },
    ClickedShow: ($, { index }) =>
      $.evolve({
        shown: (shown) =>
          shown.includes(index) ? shown.filter((each) => each !== index) : [...shown, index],
      }),
    ClickedAdd: ($) => {
      const rows = shownRows($.props.rows);
      const blank = rows.findIndex(isBlankPair);
      return blank === -1
        ? $.emit(Events.Changed({ rows: [...rows, BLANK_PAIR] })).run(focusName(rows.length))
        : $.run(focusName(blank));
    },
    Removed: ($, { index }) => {
      const rows = shownRows($.props.rows);
      return $.set({ shown: [] })
        .emit(Events.Changed({ rows: replaced(rows, index, []) }))
        .run(focusName(Math.max(0, Math.min(index, rows.length - 2))));
    },
    Focused: ($) => $.model,
  },
  view: (h, { shown }) => {
    const { label, disabled } = h.props;
    const rows = shownRows(h.props.rows);
    const problems = headerProblems(rows);
    return h.div.class("@container/pairs flex w-full min-w-0 flex-col items-start gap-2").children(
      h.ul
        .class("flex w-full min-w-0 flex-col gap-2")
        .attr("aria-label", label)
        .children(
          rows.map((row, index) => {
            const problem = problems[index] ?? null;
            const problemId = h.id(`problem-${index}`);
            const visible = shown.includes(index);
            const wrong = (field: "name" | "value") => problem?.field === field;
            const noteFor = (field: "name" | "value") =>
              problem !== null && wrong(field)
                ? h.p
                    .id(problemId)
                    .class("text-xs wrap-anywhere text-destructive")
                    .children(problem.message)
                : null;
            const describe = (field: "name" | "value") =>
              wrong(field)
                ? ({ "aria-invalid": "true", "aria-describedby": problemId } as const)
                : {};
            return h.li
              .key(`${index}`)
              .class("flex min-w-0 items-start gap-1")
              .children(
                h.div.class("flex min-w-0 flex-1 flex-col gap-2 @md/pairs:flex-row").children(
                  h.div.class("flex min-w-0 flex-col gap-1 @md/pairs:w-2/5").children(
                    Input(h, {
                      element: h.input
                        .ref(NameInput.at(`${index}`))
                        .class(cn(INPUT, "font-mono"))
                        .attrs({
                          ...PLAIN,
                          ...describe("name"),
                          type: "text",
                          placeholder: "Authorization",
                          "aria-label": `Header ${index + 1}, name`,
                        })
                        .on(
                          "paste",
                          ({ text }) =>
                            /[\r\n]/u.test(text.trim())
                              ? Message.Pasted({ index, text })
                              : undefined,
                          { preventDefault: true },
                        ),
                      props: { disabled: disabled, value: row.name },
                      onUpdate: ({ value }) => Message.TypedName({ index, name: value }),
                    }),
                    noteFor("name"),
                  ),
                  h.div.class("flex min-w-0 flex-col gap-1 @md/pairs:flex-1").children(
                    h.div.class("relative flex min-w-0 items-center").children(
                      Input(h, {
                        element: h.input
                          .ref(ValueInput.at(`${index}`))
                          .class(cn(INPUT, "pr-10 font-mono pointer-coarse:pr-12"))
                          .attrs({
                            ...PLAIN,
                            ...describe("value"),
                            type: visible ? "text" : "password",
                            placeholder: "Bearer …",
                            "aria-label": `Header ${index + 1}, value`,
                          }),
                        props: { disabled: disabled, value: row.value },
                        onUpdate: ({ value }) => Message.TypedValue({ index, value }),
                      }),
                      h.div.class("absolute inset-y-0 right-1 flex items-center").children(
                        Button(h, {
                          variant: "ghost",
                          size: "icon-xs",
                          className: "text-muted-foreground hover:text-foreground",
                          label: `${visible ? "Hide" : "Show"} the value of header ${index + 1}`,
                          onPress: Message.ClickedShow({ index }),
                          children: [Icon(h, visible ? "eyeOff" : "eye")],
                        }),
                      ),
                    ),
                    noteFor("value"),
                  ),
                ),
                h.span.class("flex h-8 shrink-0 items-center pointer-coarse:h-11").children(
                  RemoveButton(h, {
                    key: `remove:${index}`,
                    label: `Remove header ${index + 1}`,
                    disabled: disabled || (rows.length === 1 && isBlankPair(row)),
                    onPress: Message.Removed({ index }),
                  }),
                ),
              );
          }),
        ),
      Button(h, {
        size: "sm",
        className: "[&_svg]:size-4",
        disabled,
        onPress: Message.ClickedAdd(),
        children: [Icon(h, "plus"), "Add header"],
      }),
    );
  },
});
