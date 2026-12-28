import type { Html } from "effect/ui/html";

import { Icon } from "./Icons.ts";
import { ImprimeZero } from "./Imprime.ts";
import { Link } from "./Link.ts";

export const Gone = <M>(
  h: Html.H<M>,
  options: {
    readonly what: string;
    /** Set once it is known that the thing did exist. */
    readonly name?: string | undefined;
    readonly back: { readonly to: string; readonly label: string };
  },
) =>
  h.div
    .key("gone")
    .class(
      "flex min-h-svh flex-1 flex-col items-center justify-center py-8 text-center in-[main]:min-h-0",
    )
    .children(
      h.div
        .class("text-7xl font-extrabold font-heading tracking-tighter text-brand sm:text-8xl")
        .attr("aria-hidden", "true")
        .children("4", ImprimeZero(h), "4"),
      h.div.class("mt-4 max-w-md px-6").children(
        h.h1
          .class("font-heading text-xl tracking-heading wrap-anywhere outline-none")
          .attrs({ tabindex: "-1", "data-page-heading": "" })
          .children(
            options.name === undefined
              ? `${options.what} not found`
              : `${options.name} is no longer available`,
          ),
        h.p
          .class("mt-2 text-sm text-muted-foreground")
          .children(
            options.name === undefined
              ? "Check the link or ask the owner if you have access."
              : "It was deleted, or your access changed.",
          ),
        Link(h, options.back.to, "up")
          .class(
            "mt-6 inline-flex min-h-10 items-center pointer-coarse:min-h-11 gap-2 rounded-lg bg-secondary px-4 text-sm font-medium focus-ring hover:bg-accent",
          )
          .children(Icon(h, "arrowLeft"), options.back.label),
      ),
    );
