import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { AnswerHeld, Navigation } from "../navigation/Navigation.ts";
import { ConfirmDialog } from "./ConfirmDialog.ts";

const MOST_SAVES = Duration.millis(300);

const UnsavedGuardMessage = UiSchema.TaggedEnum({
  HeldStep: {},
  WaitedForSave: {},
  ClickedDiscard: {},
  ClickedKeep: {},
  Settled: {},
});

const UnsavedGuardEvents = UiSchema.TaggedEnum({ Discarded: {} });

const WaitForSave = Command.make("WaitForSave", {}, () => Effect.sleep(MOST_SAVES));

const UnsavedGuardNoDeps = Html.component({
  name: "UnsavedGuard",
  props: Schema.Struct({
    unsaved: Schema.NullOr(Schema.String),
    saving: Schema.Boolean,
    /** Stands in for the question about unsaved changes. */
    question: Schema.optionalKey(
      Schema.Struct({
        title: Schema.String,
        description: Schema.String,
        confirmLabel: Schema.String,
      }),
    ),
  }),
  model: Schema.Struct({ step: Schema.Literals(["none", "waiting", "asking"]) }),
  message: UnsavedGuardMessage,
  events: UnsavedGuardEvents,
}).make({
  init: () => ({ step: "none" as const }),
  onPropsChange: ({ unsaved }) => (unsaved === null ? UnsavedGuardMessage.Settled() : undefined),
  update: {
    HeldStep: ($) =>
      $.props.saving
        ? $.set({ step: "waiting" }).run(
            WaitForSave.make().pipe(Command.map(() => UnsavedGuardMessage.WaitedForSave())),
          )
        : $.set({ step: "asking" }),
    WaitedForSave: ($) => ($.model.step === "waiting" ? $.set({ step: "asking" }) : $.model),
    Settled: () => ({ step: "none" }),
    ClickedDiscard: ($) =>
      $.set({ step: "none" })
        .emit(UnsavedGuardEvents.Discarded())
        .run(AnswerHeld.make({ leave: true }).pipe(Command.asNoop)),
    ClickedKeep: ($) =>
      $.set({ step: "none" }).run(AnswerHeld.make({ leave: false }).pipe(Command.asNoop)),
  },
  subscriptions: ({ props }) =>
    props.unsaved === null
      ? []
      : [
          Subscription.make(
            "holds",
            Stream.unwrap(Effect.map(Navigation, ({ holds }) => holds)).pipe(
              Stream.map(() => UnsavedGuardMessage.HeldStep()),
            ),
          ),
        ],
  view: (h, { step }) =>
    ConfirmDialog(h, {
      key: "discard",
      props: {
        open: step === "asking",
        ...(h.props.saving
          ? {
              title: "Leave before the save finishes?",
              description: `${h.props.unsaved ?? "This page"} is still being saved. If the save fails, your changes are lost.`,
              confirmLabel: "Leave anyway",
              cancelLabel: "Stay",
            }
          : {
              title: "Discard unsaved changes?",
              description: `Your changes to ${h.props.unsaved ?? "this page"} have not been saved.`,
              confirmLabel: "Discard changes",
              cancelLabel: "Keep editing",
              ...h.props.question,
            }),
        pending: false,
        problem: null,
      },
      onEmit: {
        Confirmed: () => UnsavedGuardMessage.ClickedDiscard(),
        Closed: () => UnsavedGuardMessage.ClickedKeep(),
      },
    }),
});

export const UnsavedGuard = UnsavedGuardNoDeps.pipe(Component.provide(AnswerHeld.layer));
