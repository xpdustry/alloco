import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ButtonShape } from "./Button.ts";
import { Fold } from "./Fold.ts";

export const NOTE = "text-xs wrap-anywhere whitespace-pre-line text-muted-foreground";

const NOTE_SHOWN = 6;

const FoldedNoteMessage = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean },
  Searched: {},
});

/** The node matches a search word by word, without regard to case. */
const isFoundIn = (text: string, search: string) => {
  const lower = text.toLowerCase();
  return search
    .toLowerCase()
    .split(/\s+/u)
    .some((word) => word !== "" && lower.includes(word));
};

const foldedOf = (text: string) => text.split("\n").slice(NOTE_SHOWN).join("\n");

/** A note of many lines shows the first few, so one entry does not push the others off the screen. */
export const FoldedNote = Html.component({
  name: "FoldedNote",
  props: Schema.Struct({ text: Schema.String, search: Schema.String }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: FoldedNoteMessage,
}).make({
  init: ($) => ({ open: isFoundIn(foldedOf($.props.text), $.props.search) }),
  onPropsChange: (props, previous) =>
    props.search === previous.search ? undefined : FoldedNoteMessage.Searched(),
  update: {
    Toggled: ($, { open }) => $.set({ open }),
    Searched: ($) =>
      $.set({ open: $.model.open || isFoundIn(foldedOf($.props.text), $.props.search) }),
  },
  view: (h, { open }) =>
    Fold(h, {
      key: "note",
      open,
      onToggle: (next) => FoldedNoteMessage.Toggled({ open: next }),
      findable: true,
      head: (trigger) => [
        h.p.class(NOTE).children(h.props.text.split("\n").slice(0, NOTE_SHOWN).join("\n")),
        trigger(
          ButtonShape(h, {
            size: "sm",
            variant: "ghost",
            className: "z-2 -ml-2.5 text-muted-foreground",
          }),
        ).children(open ? "Show fewer" : "Show all"),
      ],
      children: [h.p.class(NOTE).children(foldedOf(h.props.text))],
    }),
});
