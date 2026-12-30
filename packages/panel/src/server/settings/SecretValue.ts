import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { Badge } from "../../ui/Badge.ts";
import { Button, PlainButton } from "../../ui/Button.ts";
import { copiedNotice, CopyText, CopyValue } from "../../ui/CopyValue.ts";
import { Icon, Spinner } from "../../ui/Icons.ts";
import { failureNotice } from "../../ui/notices.ts";
import { Problem } from "../../ui/problem.ts";
import { RevealSecret, VariableOwner } from "../../variables/unitVariablesApi.ts";

const Purpose = Schema.Literals(["show", "copy"]);

const UnitSecretValueMessage = UiSchema.TaggedEnum({
  ClickedReveal: { purpose: Purpose },
  ClickedHide: {},
  LostAccess: {},
  SucceededReveal: { purpose: Purpose, secret: Schema.Redacted(Schema.String) },
  FailedReveal: { problem: Problem },
  SettledCopy: { copied: Schema.Boolean },
});

export const UnitSecretValue = Html.component({
  name: "UnitSecretValue",
  props: Schema.Struct({
    owner: VariableOwner,
    name: Schema.String,
    mayReveal: Schema.Boolean,
  }),
  model: Schema.Struct({
    shown: Schema.Redacted(Schema.String).pipe(Schema.NullOr),
    waiting: Schema.NullOr(Purpose),
  }),
  message: UnitSecretValueMessage,
}).make({
  init: () => ({ shown: null, waiting: null }),
  onPropsChange: (props, previous) =>
    previous.mayReveal && !props.mayReveal ? UnitSecretValueMessage.LostAccess() : undefined,
  update: {
    ClickedReveal: ($, { purpose }) =>
      $.model.waiting !== null || !$.props.mayReveal
        ? $.model
        : $.evolve({ waiting: purpose }).run(
            RevealSecret.make({ owner: $.props.owner, key: $.props.name }).pipe(
              Command.match({
                onSuccess: (secret) => UnitSecretValueMessage.SucceededReveal({ purpose, secret }),
                onFailure: (problem) => UnitSecretValueMessage.FailedReveal({ problem }),
              }),
            ),
          ),
    ClickedHide: ($) => $.evolve({ shown: null }),
    LostAccess: ($) => $.set({ shown: null, waiting: null }),
    SucceededReveal: ($, { purpose, secret }) => {
      if ($.model.waiting === null) return $.model;
      return purpose === "show"
        ? $.set({ shown: secret, waiting: null })
        : $.evolve({ waiting: null }).run(
            CopyText.make({ text: secret }).pipe(
              Command.map((copied) => UnitSecretValueMessage.SettledCopy({ copied })),
            ),
          );
    },
    FailedReveal: ($, { problem }) =>
      $.evolve({ waiting: null }).send(
        ToastProvider,
        failureNotice(`Could not reveal ${$.props.name}`, problem),
      ),
    SettledCopy: ($, { copied }) => $.send(ToastProvider, copiedNotice($.props.name, copied)),
  },
  view: (h, { shown, waiting }) => {
    const { name, mayReveal } = h.props;
    const badge = Badge(h, { variant: "outline" }).children(Icon(h, "key", "size-3"), "Secret");
    if (!mayReveal) return h.span.class("flex min-w-0 items-center gap-2.5").children(badge);
    return h.span
      .class("flex min-w-0 items-center gap-2.5 pointer-coarse:-my-1 pointer-coarse:gap-3")
      .children(
        shown === null
          ? PlainButton(h)
              .key("hidden")
              // oxlint-disable-next-line alloco/panel-copy-value -- the value is not in the page, so CopyValue cannot copy it: the press reads it first.
              .class("group/copy copy-value items-center py-0")
              .attrs({
                // oxlint-disable-next-line alloco/panel-copy-value -- the value is not in the page, so CopyValue cannot copy it: the press reads it first.
                "data-slot": "copy-value",
                "aria-label": `Copy ${name}`,
                disabled: waiting === null ? undefined : "",
              })
              .on("click", UnitSecretValueMessage.ClickedReveal({ purpose: "copy" }))
              .children(
                badge,
                waiting === "copy"
                  ? Spinner(h, "size-3")
                  : Icon(
                      h,
                      "copy",
                      "mt-0.5 size-3 text-muted-foreground/75 group-hover/copy:text-foreground group-focus-visible/copy:text-foreground",
                    ),
              )
          : CopyValue(h, {
              key: "shown",
              props: { text: Redacted.value(shown), what: name, long: "wrap" },
            }),
        Button(h, {
          variant: "ghost",
          size: "icon-xs",
          label: shown === null ? `Reveal ${name}` : `Hide ${name}`,
          loading: waiting === "show",
          disabled: waiting !== null,
          onPress:
            shown === null
              ? UnitSecretValueMessage.ClickedReveal({ purpose: "show" })
              : UnitSecretValueMessage.ClickedHide(),
          children: [Icon(h, shown === null ? "eye" : "eyeOff")],
        }),
      );
  },
});
