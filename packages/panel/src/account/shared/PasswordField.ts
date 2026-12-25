import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { Button } from "../../ui/Button.ts";
import { copiedNotice, CopyText, inSentence } from "../../ui/CopyValue.ts";
import { FormField } from "../../ui/FormField.ts";
import { Icon } from "../../ui/Icons.ts";
import { passwordStrength, type StrengthTone } from "./accountRules.ts";

const PasswordFieldMessage = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  ClickedShow: {},
  ClickedCopy: {},
  SettledCopy: { copied: Schema.Boolean },
});

const PasswordFieldEvents = UiSchema.TaggedEnum({ Updated: { value: Schema.String } });

const BARS: Readonly<Record<StrengthTone, string>> = {
  danger: "bg-destructive",
  warn: "bg-warning",
  info: "bg-chart-2",
  ok: "bg-success",
};

const WORDS: Readonly<Record<StrengthTone, string>> = {
  danger: "text-destructive-foreground",
  warn: "text-warning-foreground",
  info: "text-chart-2",
  ok: "text-success-foreground",
};

const StrengthMeter = <M>(h: Html.H<M>, password: string) => {
  const { score, label, tone, checks } = passwordStrength(password);
  if (score === 0) return null;
  return h.div
    .class("flex flex-col gap-2")
    .attr("aria-live", "polite")
    .children(
      h.div.class("flex items-center gap-2").children(
        h.div
          .class("grid flex-1 grid-cols-4 gap-1.5")
          .attrs({
            role: "meter",
            "aria-label": "Password strength",
            "aria-valuemin": "0",
            "aria-valuemax": "4",
            "aria-valuenow": `${score}`,
            "aria-valuetext": label,
          })
          .children(
            [1, 2, 3, 4].map((segment) =>
              h.span
                .key(`${segment}`)
                .class(
                  "h-1 rounded-full transition-colors",
                  segment <= score ? BARS[tone] : "bg-muted",
                ),
            ),
          ),
        h.span.class("text-xs font-medium", WORDS[tone]).children(label),
      ),
      score === 4
        ? null
        : h.ul.class("grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-muted-foreground").children(
            checks.map(({ key, label: rule, met }) =>
              h.li
                .key(key)
                .class("flex items-center gap-1.5")
                .children(
                  h.span
                    .class(
                      "flex size-3.5 shrink-0 items-center justify-center rounded-full",
                      met
                        ? "bg-success/15 text-success-foreground"
                        : "bg-muted ring-1 ring-border ring-inset",
                    )
                    .attr("aria-hidden", "true")
                    .children(met ? Icon(h, "check", "size-2.5") : null),
                  h.span.class(met && "text-foreground/85").children(rule),
                ),
            ),
          ),
    );
};

export const PasswordField = Html.component({
  name: "PasswordField",
  props: Schema.Struct({
    label: Schema.String,
    value: Schema.String,
    autocomplete: Schema.Literals(["new-password", "current-password", "off"]),
    subject: Schema.optionalKey(Schema.String),
    hint: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
    error: Schema.optionalKey(Schema.NullOr(Schema.String)),
    placeholder: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
    strength: Schema.optionalKey(Schema.Boolean),
    copyable: Schema.optionalKey(Schema.Boolean),
    disabled: Schema.optionalKey(Schema.Boolean),
    required: Schema.optionalKey(Schema.Boolean),
    code: Schema.optionalKey(Schema.Boolean),
    unlabelled: Schema.optionalKey(Schema.Boolean),
    mono: Schema.optionalKey(Schema.Boolean),
    /** Set for the field a dialog opens on. */
    autofocus: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({ shown: Schema.Boolean }),
  message: PasswordFieldMessage,
  events: PasswordFieldEvents,
}).make({
  init: () => ({ shown: false }),
  update: {
    Typed: ($, { value }) => $.emit(PasswordFieldEvents.Updated({ value })),
    ClickedShow: ($) => $.evolve({ shown: (shown) => !shown }),
    ClickedCopy: ($) =>
      $.run(
        CopyText.make({ text: Redacted.make($.props.value) }).pipe(
          Command.map((copied) => PasswordFieldMessage.SettledCopy({ copied })),
        ),
      ),
    SettledCopy: ($, { copied }) =>
      $.send(ToastProvider, copiedNotice($.props.subject ?? "Password", copied)),
  },
  view: (h, { shown }) => {
    const { props } = h;
    const subject = props.subject ?? "password";
    return FormField(h, {
      key: "field",
      label: props.label,
      value: props.value,
      type: shown ? "text" : "password",
      autocomplete: props.autocomplete,
      placeholder: props.placeholder,
      hint: props.hint,
      error: props.error,
      disabled: props.disabled === true,
      mono: props.mono === true || props.code === true || props.unlabelled === true,
      required: props.required,
      code: props.code,
      unlabelled: props.unlabelled,
      onUpdate: (value) => PasswordFieldMessage.Typed({ value }),
      ...(props.autofocus === true
        ? {
            decorate: (input: Html.H<typeof PasswordFieldMessage.Type>["input"]) =>
              input.attr("autofocus", ""),
          }
        : {}),
      after: [
        props.copyable === true && Str.isNonEmpty(props.value)
          ? Button(h, {
              variant: "ghost",
              size: "icon-xs",
              className: "touch-target relative text-muted-foreground hover:text-foreground",
              label: `Copy ${inSentence(subject)}`,
              onPress: PasswordFieldMessage.ClickedCopy(),
              children: [Icon(h, "copy")],
            })
          : null,
        Button(h, {
          variant: "ghost",
          size: "icon-xs",
          className: "touch-target relative text-muted-foreground hover:text-foreground",
          label: shown ? `Hide ${subject}` : `Show ${subject}`,
          onPress: PasswordFieldMessage.ClickedShow(),
          children: [Icon(h, shown ? "eyeOff" : "eye")],
        }),
      ],
      below: [props.strength === true ? StrengthMeter(h, props.value) : null],
    });
  },
});
