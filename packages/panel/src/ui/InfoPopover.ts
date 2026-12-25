import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Popover } from "effect/ui/kit";

import { Navigation } from "../navigation/Navigation.ts";

const InfoPopoverMessage = UiSchema.TaggedEnum({ RequestedOpen: { open: Schema.Boolean } });

const POSITIONER = "isolate z-50 m-0 overflow-visible border-0 bg-transparent p-0 outline-none";

const POPUP =
  "z-50 flex max-h-(--available-height) max-w-(--available-width) origin-(--transform-origin) flex-col overflow-hidden rounded-lg bg-popover text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden transition-none duration-(--duration-pop) motion-reduce:animate-none! data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:fill-mode-forwards";

export const INFO_POPUP = {
  note: `${POPUP} w-fit max-w-[min(20rem,var(--available-width))] gap-1 px-3 py-2 text-xs`,
  panel: `${POPUP} w-72 overflow-y-auto p-3 text-xs`,
} as const;

export const INFO_POSITIONER = POSITIONER;

export const InfoPopover = Html.component({
  name: "InfoPopover",
  props: Schema.Struct({
    align: Schema.optionalKey(Schema.Literals(["start", "center", "end"])),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: InfoPopoverMessage,
}).make({
  init: () => ({ open: false }),
  update: { RequestedOpen: ($, { open }) => $.evolve({ open }) },
  subscriptions: ({ model }) =>
    model.open
      ? [
          Subscription.make(
            "back",
            Navigation.pipe(
              Effect.map(({ backs }) =>
                Stream.map(backs, () => InfoPopoverMessage.RequestedOpen({ open: false })),
              ),
              Stream.unwrap,
            ),
          ),
        ]
      : [],
  parts: (p, { open }) =>
    p.child(Popover, {
      props: { open, sideOffset: 4, align: p.props.align ?? "center" },
      onEmit: {
        RequestedOpen: () => InfoPopoverMessage.RequestedOpen({ open: true }),
        RequestedClose: () => InfoPopoverMessage.RequestedOpen({ open: false }),
        Settled: () => undefined,
      },
      parts: (popover) => popover,
    }),
});
