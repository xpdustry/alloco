import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

/** One icon in a `radiogroup`: a radio that is drawn as its icon. */
export const IconRadio = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly group: string;
    readonly label: string;
    readonly checked: boolean;
    readonly disabled: boolean;
    readonly className: string;
    readonly onPick: M;
    readonly face: C;
  },
) =>
  h.label
    .key(options.key)
    .class(options.className)
    .attr("title", options.label)
    .children(
      h.input
        .class("peer sr-only")
        .attrs({ type: "radio", name: options.group, "aria-label": options.label })
        .checked(options.checked)
        .disabled(options.disabled)
        .on("change", options.onPick),
      options.face,
    );

export const ICON_FACE =
  "flex size-full cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors peer-checked:bg-muted peer-checked:text-foreground peer-checked:ring-2 peer-checked:ring-foreground peer-focus-visible:outline-3 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring/35 peer-disabled:cursor-default hover:bg-muted hover:text-foreground peer-disabled:hover:bg-transparent";
