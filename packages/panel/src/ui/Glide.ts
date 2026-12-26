import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { UnfoldArrivals } from "./Disclosure.ts";

type Built<M, Tag extends "div" | "ul" | "ol"> = ReturnType<Html.H<M>[Tag]["class"]>;

/**
 * Moves its height when a choice adds, removes or replaces its children. Give each child a key: one
 * that is patched in place does not count. It never scrolls: give `reveals` to the control.
 */
export const Glide = <
  M,
  const C extends View.Children<M>,
  Content extends Built<M, "div"> | Built<M, "ul"> | Built<M, "ol"> = Built<M, "div">,
>(
  h: Html.H<M>,
  options: {
    readonly key?: string;
    readonly className?: string;
    /** What lays the children out. */
    readonly content?: Content;
    /** Set for a list: quicker, and several rows at once show without motion. */
    readonly rows?: boolean;
    readonly children: C;
  },
) => {
  const box = h.div.class("min-w-0", options.className).children(
    (options.content ?? h.div.class("flow-root"))
      .attr("data-slot", "glide")
      .onMount(UnfoldArrivals({ as: options.rows === true ? "rows" : "fields" }))
      .children(options.children),
  );
  return options.key === undefined ? box : box.key(options.key);
};
