import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { returnFocusFromPill, showUnsavedForm } from "../browser/focusReturn.ts";
import { revealFocus } from "../browser/watchViewport.ts";
import { AnswerHeld, Navigation } from "../navigation/Navigation.ts";
import { Announce } from "../ui/Announcer.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { DiscardUnsaved, SaveUnsaved, UnsavedForms, UnsavedState } from "../ui/UnsavedForms.ts";

const EXIT = Duration.millis(200);

const NAME =
  "touch-target relative min-w-0 truncate rounded-sm focus-ring hover:underline phone:min-w-11";

const UnsavedPillMessage = UiSchema.TaggedEnum({
  Changed: { state: UnsavedState },
  Left: {},
  HeldStep: {},
  ClickedShow: { name: Schema.String },
  ClickedSave: {},
  ClickedDiscard: {},
  ConfirmedLeave: {},
  KeptEditing: {},
});
const Message = UnsavedPillMessage;

const WaitForExit = Command.make("WaitForPillExit", {}, () =>
  Effect.as(Effect.sleep(EXIT), Message.Left()),
);

const ShowForm = Command.make("ShowUnsavedForm", { args: { name: Schema.String } }, ({ name }) =>
  Effect.sync(() => showUnsavedForm(name)),
);

/** The pill takes room from a phone's page, so the field being typed in may need to move. */
const RevealFocus = Command.make("RevealFocus", {}, () => Effect.sync(revealFocus));

const ReturnFocus = Mount.make("ReturnFocusFromPill", {}, (frame: HTMLElement) =>
  Effect.as(
    Effect.acquireRelease(
      Effect.sync(() => returnFocusFromPill(frame)),
      (stop) => Effect.sync(stop),
    ),
    Component.noop,
  ),
);

const saveVerb = (forms: UnsavedState["forms"]) => (forms.length === 1 && forms[0]?.verb) || "Save";

const Names = (
  h: Html.H<typeof Message.Type>,
  options: {
    readonly forms: UnsavedState["forms"];
    readonly phone: boolean;
    readonly visited: string | null;
  },
) => {
  const { forms, phone, visited } = options;
  if (!phone)
    return forms.map(({ name }, index) =>
      PlainButton(h)
        .key(name)
        .class(NAME)
        .attrs({ "aria-label": `Show ${name}` })
        .on("click", Message.ClickedShow({ name }))
        .children(name, index < forms.length - 1 ? ",\u00a0" : null),
    );
  // A phone has room for one: the next to visit, blocked ones first.
  const order = [
    ...forms.filter(({ blocked }) => blocked),
    ...forms.filter((form) => !form.blocked),
  ];
  const next = order[(order.findIndex(({ name }) => name === visited) + 1) % order.length];
  if (next === undefined) return [];
  const more = forms.length - 1;
  return [
    PlainButton(h)
      .key("next")
      .class(cn(NAME, "flex"))
      .attrs({
        "aria-label": `Show ${next.name}${more === 0 ? "" : `, and ${more} more`}`,
      })
      .on("click", Message.ClickedShow({ name: next.name }))
      .children(
        h.span.class("truncate").children(next.name),
        more === 0
          ? null
          : h.span.class("shrink-0 text-muted-foreground tabular-nums").children(`\u00a0+${more}`),
      ),
  ];
};

const UnsavedPillNoDeps = Html.component({
  name: "UnsavedPill",
  props: Schema.Struct({ phone: Schema.Boolean }),
  model: Schema.Struct({
    /** What the pill shows, which stays as it was while it slides away. */
    shown: Schema.NullOr(UnsavedState),
    open: Schema.Boolean,
    step: Schema.Literals(["none", "waiting", "asking"]),
    visited: Schema.NullOr(Schema.String),
  }),
  message: Message,
}).make({
  init: () => ({ shown: null, open: false, step: "none", visited: null }),
  update: {
    Changed: ($, { state }) => {
      const { open, step } = $.model;
      if (Arr.isReadonlyArrayEmpty(state.forms))
        return open
          ? $.evolve({ open: false, step: "none", visited: null }).run(WaitForExit.make())
          : $.model;
      const next = $.evolve({
        shown: state,
        open: true,
        step: step === "waiting" && !state.saving ? "asking" : step,
      });
      return open
        ? next
        : next
            .run(Announce.make({ text: "Unsaved changes" }).pipe(Command.asNoop))
            .run(RevealFocus.make().pipe(Command.asNoop));
    },
    Left: ($) => ($.model.open ? $.model : $.evolve({ shown: null })),
    HeldStep: ($) => $.evolve({ step: $.model.shown?.saving === true ? "waiting" : "asking" }),
    ClickedShow: ($, { name }) =>
      $.evolve({ visited: name }).run(ShowForm.make({ name }).pipe(Command.asNoop)),
    ClickedSave: ($) => $.run(SaveUnsaved.make({ names: null }).pipe(Command.asNoop)),
    ClickedDiscard: ($) => $.run(DiscardUnsaved.make().pipe(Command.asNoop)),
    ConfirmedLeave: ($) =>
      $.evolve({ step: "none" })
        .run(DiscardUnsaved.make().pipe(Command.asNoop))
        .run(AnswerHeld.make({ leave: true }).pipe(Command.asNoop)),
    KeptEditing: ($) =>
      $.evolve({ step: "none" }).run(AnswerHeld.make({ leave: false }).pipe(Command.asNoop)),
  },
  subscriptions: ({ model }) => [
    Subscription.make(
      "forms",
      Stream.unwrap(Effect.map(UnsavedForms, ({ changes }) => changes)).pipe(
        Stream.map((state) => Message.Changed({ state })),
      ),
    ),
    model.open &&
      Subscription.make(
        "holds",
        Stream.unwrap(Effect.map(Navigation, ({ holds }) => holds)).pipe(
          Stream.map(() => Message.HeldStep()),
        ),
      ),
  ],
  view: (h, { shown, open, step, visited }) =>
    h.div
      .class("contents")
      .onMount(ReturnFocus())
      .children(
        shown === null
          ? null
          : h.div
              .key("pill")
              .class(
                "absolute left-1/2 z-30 flex w-max max-w-11/12 -translate-x-1/2 items-center gap-0.5 rounded-full border border-foreground/15 py-1 pr-1 pl-3 text-sm pointer-coarse:pr-2.5 text-popover-foreground",
                "transition duration-200 ease-panel motion-reduce:transition-none starting:translate-y-4 starting:opacity-0 tight:not-focus-within:hidden",
                open ? undefined : "pointer-events-none translate-y-4 opacity-0",
              )
              .attrs({
                role: "region",
                "aria-label": "Unsaved changes",
                "data-unsaved-pill": "",
                inert: open ? undefined : "",
              })
              .children(
                h.span
                  .class("size-2 shrink-0 rounded-full bg-warning-foreground")
                  .attr("aria-hidden", "true"),
                h.span
                  .class("mx-1.5 flex min-w-0 items-baseline")
                  .children(
                    h.span.key("label").class("shrink-0 phone:sr-only").children("Unsaved:\u00a0"),
                    ...Names(h, { forms: shown.forms, phone: h.props.phone, visited }),
                  ),
                Button(h, {
                  variant: "ghost",
                  className: "shrink-0 rounded-full px-2.5 text-muted-foreground",
                  disabled: shown.saving,
                  onPress: Message.ClickedDiscard(),
                  children: ["Discard"],
                }),
                Button(h, {
                  variant: "brand",
                  className: "shrink-0 rounded-full px-3.5",
                  loading: shown.saving,
                  disabled: shown.forms.some(({ blocked }) => blocked),
                  onPress: Message.ClickedSave(),
                  children: [saveVerb(shown.forms)],
                }),
              ),
        ConfirmDialog(h, {
          key: "leave",
          props: {
            open: step === "asking",
            title: "Discard unsaved changes?",
            description: "Your changes on this page have not been saved.",
            confirmLabel: "Discard changes",
            cancelLabel: "Keep editing",
            pending: false,
            problem: null,
          },
          onEmit: {
            Confirmed: () => Message.ConfirmedLeave(),
            Closed: () => Message.KeptEditing(),
          },
        }),
      ),
});

export const UnsavedPill = UnsavedPillNoDeps.pipe(Component.provide(AnswerHeld.layer));
