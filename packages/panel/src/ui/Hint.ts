import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { TooltipBox } from "./Tooltip.ts";

/** A button that says more about itself on hover and focus. */
export const Hint = <M, const C extends View.Children<M>[number] | View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly key?: string;
    readonly props: {
      readonly text: string | null;
      /** Set when the content does not name the button. */
      readonly label?: string;
      readonly look: string;
      readonly attrs?: Record<string, string>;
      readonly side?: "top" | "right" | "bottom" | "left";
    };
    readonly onEmit?: { readonly Pressed?: () => M | undefined };
    readonly slots?: { readonly content?: C };
  },
) => {
  const { text, label, look, attrs, side = "top" } = options.props;
  const pressed = options.onEmit?.Pressed;
  return TooltipBox(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    text,
    side,
    trigger: (tooltip) => {
      const button = tooltip
        .trigger(h.button.class(look))
        .attrs({ ...attrs, type: "button", "aria-label": label });
      const interactive = pressed === undefined ? button : button.on("click", () => pressed());
      return [
        options.slots?.content === undefined
          ? interactive
          : interactive.children(options.slots.content),
      ];
    },
  });
};
