import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { PlainButton } from "./Button.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "./InfoPopover.ts";

/** A mark that says what it stands for on hover, and on a tap. */
export const InfoNote = <M, const C extends View.Children<M>, const N extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly look: string;
    readonly children: C;
    readonly note: N;
  },
) =>
  InfoPopover(h, {
    key: options.key,
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: PlainButton(h), openOnHover: true, delay: 250 })
          .class("touch-target relative shrink-0 cursor-help rounded-sm focus-ring", options.look)
          .attr("aria-label", options.label)
          .children(options.children),
        popover
          .portal(h.div)
          ?.children(
            popover
              .positioner(h.div.class(INFO_POSITIONER))
              .children(
                popover
                  .popup(h.div.class(INFO_POPUP.note).attr("aria-label", options.label))
                  .children(options.note),
              ),
          ) ?? null,
      ),
  });
