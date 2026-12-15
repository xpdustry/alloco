import type { ComponentProps, MouseEvent } from "react";

import { panelHref } from "./links.ts";
import { navigate } from "./router.ts";

const opensElsewhere = (event: MouseEvent) =>
  event.button !== 0 || [event.metaKey, event.ctrlKey, event.shiftKey, event.altKey].includes(true);

/** Client-side router link backed by a real <a href> so middle-click and copy-link work. */
export function Link({
  to,
  onClick,
  ...props
}: Omit<ComponentProps<"a">, "href"> & { readonly to: string }) {
  return (
    <a
      href={panelHref(to)}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || opensElsewhere(event)) return;
        event.preventDefault();
        navigate(to);
      }}
      {...props}
    />
  );
}
