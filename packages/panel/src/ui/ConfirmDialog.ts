import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { BulletList } from "./BulletList.ts";
import { Button } from "./Button.ts";
import { ProblemBanner } from "./Callout.ts";
import { Dialog, DialogCancel } from "./Dialog.ts";
import { Problem } from "./problem.ts";
import { TextField } from "./TextField.ts";

const ConfirmDialogMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedTyped: { typed: Schema.String },
  ClickedConfirm: {},
  ClickedCancel: {},
});

const AffectedList = Schema.Struct({ words: Schema.String, items: Schema.Array(Schema.String) });

export const AffectedLists = <M>(h: Html.H<M>, lists: ReadonlyArray<typeof AffectedList.Type>) =>
  lists.map(({ words, items }) =>
    h.div
      .key(words)
      .children(
        h.p(words),
        items.length === 0
          ? null
          : h.ul
              .class("mt-1 font-mono text-xs text-foreground")
              .children(items.map((item) => h.li.key(item).children(item))),
      ),
  );

const ConfirmDialogEvents = UiSchema.TaggedEnum({ Confirmed: {}, Closed: {} });

const ConfirmDialogProps = Schema.Struct({
  open: Schema.Boolean,
  title: Schema.String,
  description: Schema.optionalKey(Schema.String),
  /** What is acted on, such as a path. */
  target: Schema.optionalKey(Schema.String),
  /** Everything acted on, in a list that scrolls. */
  items: Schema.optionalKey(
    Schema.Struct({ label: Schema.String, names: Schema.Array(Schema.String) }),
  ),
  /** What confirming does, one line each. */
  lines: Schema.optionalKey(Schema.Array(Schema.String)),
  linesLabel: Schema.optionalKey(Schema.String),
  notes: Schema.optionalKey(Schema.Array(Schema.String)),
  lists: Schema.optionalKey(Schema.Array(AffectedList)),
  /** Stands out below the rest, for what cannot be taken back. */
  warning: Schema.optionalKey(Schema.String),
  confirmDisabled: Schema.optionalKey(Schema.Boolean),
  confirmLabel: Schema.String,
  /** For a choice that takes nothing away: the button is not red. */
  harmless: Schema.optionalKey(Schema.Boolean),
  cancelLabel: Schema.optionalKey(Schema.String),
  pending: Schema.Boolean,
  typeToConfirm: Schema.optionalKey(Schema.String),
  problem: Schema.NullOr(Problem),
});

export type ConfirmDialogProps = typeof ConfirmDialogProps.Type;

export const ConfirmDialog = Html.component({
  name: "ConfirmDialog",
  props: ConfirmDialogProps,
  model: Schema.Struct({ typed: Schema.String }),
  message: ConfirmDialogMessage,
  events: ConfirmDialogEvents,
  /** Shown between what confirming does and its warning. */
  slots: ["effects"],
}).make({
  init: () => ({ typed: "" }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? ConfirmDialogMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.evolve({ typed: "" }),
    UpdatedTyped: ($, { typed }) => $.evolve({ typed }),
    ClickedConfirm: ($) => $.emit(ConfirmDialogEvents.Confirmed()),
    ClickedCancel: ($) => $.emit(ConfirmDialogEvents.Closed()),
  },
  view: (h, model) => {
    const {
      typeToConfirm,
      pending,
      lines = [],
      notes = [],
      lists = [],
      warning,
      target,
      items,
    } = h.props;
    return Dialog(h, {
      alert: true,
      open: h.props.open,
      title: h.props.title,
      ...(h.props.description === undefined ? {} : { description: h.props.description }),
      dismissible: !pending,
      onClose: ConfirmDialogMessage.ClickedCancel(),
      body: () => [
        lines.length + notes.length + lists.length === 0 &&
        warning === undefined &&
        target === undefined &&
        items === undefined
          ? null
          : h.div
              .key("consequences")
              .class("flex flex-col gap-2 text-sm text-muted-foreground not-last:mb-4")
              .children(
                target === undefined
                  ? null
                  : h.p.class("font-mono text-xs wrap-anywhere text-foreground").children(target),
                items === undefined
                  ? null
                  : h.ul
                      .class(
                        "max-h-40 overflow-y-auto rounded-md border px-3 py-2 font-mono text-xs text-foreground focus-ring",
                      )
                      .attrs({ "aria-label": items.label, tabindex: "0" })
                      .children(
                        items.names.map((name) =>
                          h.li.key(name).class("py-0.5 wrap-anywhere").children(name),
                        ),
                      ),
                lines.length === 0 ? null : BulletList(h, lines, h.props.linesLabel),
                notes.map((note) => h.p.key(note).children(note)),
                AffectedLists(h, lists),
                h.slots.effects,
                warning === undefined
                  ? null
                  : h.p.class("font-medium text-foreground").children(warning),
              ),
        typeToConfirm === undefined
          ? null
          : TextField(h, {
              key: "typed",
              label: `Type ${typeToConfirm} to confirm`,
              value: model.typed,
              disabled: pending,
              onUpdate: (typed) => ConfirmDialogMessage.UpdatedTyped({ typed }),
            }),
        h.props.problem === null ? null : ProblemBanner(h, { error: h.props.problem }),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog, { label: h.props.cancelLabel ?? "Cancel", disabled: pending }),
        Button(h, {
          variant: h.props.harmless === true ? "default" : "destructive",
          loading: pending,
          disabled:
            h.props.confirmDisabled === true ||
            (typeToConfirm !== undefined && model.typed !== typeToConfirm),
          onPress: ConfirmDialogMessage.ClickedConfirm(),
          children: [h.props.confirmLabel],
        }),
      ],
    });
  },
});
