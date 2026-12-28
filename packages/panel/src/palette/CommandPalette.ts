import * as Schema from "effect/Schema";
import { Component, UiSchema } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";

import { ProblemBanner } from "../ui/Callout.ts";
import { CommandPaletteItem, FailedRead } from "./CommandPaletteItem.ts";

const CommandPaletteDialog = Component.lazy("CommandPaletteDialog", () =>
  import("./CommandPaletteDialog.ts").then((module) => module.CommandPaletteDialog),
);

const CommandPaletteMessage = UiSchema.TaggedEnum({
  Opened: {},
  PressedShortcut: {},
  HeldShortcut: {},
  RequestedClose: {},
  Closed: {},
  Picked: { id: Schema.String },
  Retried: {},
});

const CommandPaletteEvents = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  Closed: {},
  Picked: { id: Schema.String },
  Retried: {},
});

const SHORTCUT = { mod: true, shift: false, whileTyping: true, whileModal: true } as const;

/** With Caps Lock on, the browser reports "K" without Shift. */
const KEYS = ["k", "K"];

export const CommandPalette = Html.component({
  name: "CommandPalette",
  props: Schema.Struct({
    open: Schema.Boolean,
    items: Schema.Array(CommandPaletteItem),
    loading: Schema.Boolean,
    failed: Schema.optionalKey(FailedRead),
  }),
  model: Schema.Struct({ openings: Schema.Finite }),
  message: CommandPaletteMessage,
  events: CommandPaletteEvents,
}).make({
  init: ($) => ({ openings: $.props.open ? 1 : 0 }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? CommandPaletteMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.evolve({ openings: (count) => count + 1 }),
    PressedShortcut: ($) =>
      $.emit(
        $.props.open ? CommandPaletteEvents.RequestedClose() : CommandPaletteEvents.RequestedOpen(),
      ),
    HeldShortcut: ($) => $.model,
    RequestedClose: ($) => $.emit(CommandPaletteEvents.RequestedClose()),
    Closed: ($) => $.emit(CommandPaletteEvents.Closed()),
    Picked: ($, { id }) => $.emit(CommandPaletteEvents.Picked({ id })),
    Retried: ($) => $.emit(CommandPaletteEvents.Retried()),
  },
  subscriptions: () => [
    HtmlSubscription.shortcuts(
      KEYS.flatMap((key) => [
        { ...SHORTCUT, key, message: CommandPaletteMessage.PressedShortcut() },
        { ...SHORTCUT, key, repeat: true, message: CommandPaletteMessage.HeldShortcut() },
      ]),
    ),
  ],
  view: (h, { openings }) =>
    h.div.class("contents").children(
      openings === 0
        ? null
        : CommandPaletteDialog(h, {
            key: `opening:${openings}`,
            props: h.props,
            onEmit: {
              RequestedClose: () => CommandPaletteMessage.RequestedClose(),
              Closed: () => CommandPaletteMessage.Closed(),
              Picked: ({ id }) => CommandPaletteMessage.Picked({ id }),
              Retried: () => CommandPaletteMessage.Retried(),
            },
            fallback: (result) =>
              h.div.class("fixed inset-x-4 top-4 z-50 mx-auto max-w-lg empty:hidden").children(
                h.props.open && result._tag === "Failure"
                  ? ProblemBanner(h, {
                      error: result.cause,
                      retry: { onPress: CommandPaletteMessage.Opened(), pending: false },
                    })
                  : null,
              ),
          }),
    ),
});
