import type { ComponentProps, MouseEvent } from "react";

import { panelHref } from "./links.ts";
import { navigate, switchRoot, up } from "./router.ts";

/** Whether a click is the browser's own: a new tab, a new window, a download. */
export const opensElsewhere = (event: MouseEvent) =>
  event.button !== 0 || [event.metaKey, event.ctrlKey, event.shiftKey, event.altKey].includes(true);

/**
 * Client-side router link backed by a real <a href> so middle-click and copy-link work. `replace`
 * swaps this entry, as a section of the same screen does. `up` goes to the parent `to`: back to it
 * when it is beneath this place, else in this place. `root` switches to a dock destination.
 */
export function Link({
  to,
  replace = false,
  up: goesUp = false,
  root = false,
  onClick,
  ...props
}: Omit<ComponentProps<"a">, "href"> & {
  readonly to: string;
  readonly replace?: boolean;
  readonly up?: boolean;
  readonly root?: boolean;
}) {
  return (
    <a
      href={panelHref(to)}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || opensElsewhere(event)) return;
        event.preventDefault();
        if (goesUp) up(to);
        else if (root) switchRoot(to);
        else navigate(to, { replace });
      }}
      {...props}
    />
  );
}
