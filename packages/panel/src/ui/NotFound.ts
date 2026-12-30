import type { Html } from "effect/ui/html";

import { buttonLook } from "./Button.ts";
import { RetryButton } from "./Callout.ts";
import { Icon } from "./Icons.ts";
import { ImprimeZero } from "./Imprime.ts";
import { Link } from "./Link.ts";
import { problemOf, sentenceOf } from "./problem.ts";

const StatusFigure = <M>(h: Html.H<M>, status: number) =>
  h.div
    .class("text-7xl font-extrabold font-heading tracking-tighter text-brand sm:text-8xl")
    .attr("aria-hidden", "true")
    .children(
      Array.from(String(status), (digit, index) =>
        h.span
          .key(`${index}`)
          .children(
            digit === "0"
              ? [ImprimeZero(h), h.span.class("hidden forced-colors:inline").children("0")]
              : digit,
          ),
      ),
    );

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
      StatusFigure(h, 404),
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
          .class(buttonLook({ variant: "secondary", className: "mt-6" }))
          .children(Icon(h, "arrowLeft"), options.back.label),
      ),
    );

/** Stands in for the whole panel when it cannot tell who is signed in, so it brings its own way out. */
export const PanelFailed = <M>(
  h: Html.H<M>,
  options: { readonly error: unknown; readonly pending: boolean },
) => {
  const problem = problemOf(options.error);
  return h.main
    .key("unreachable")
    .class("visible-frame flex w-full flex-col overflow-y-auto px-6 py-8 text-center")
    .children(
      h.div
        .class("m-auto max-w-md")
        .attr("role", "alert")
        .children(
          problem.status === null ? null : StatusFigure(h, problem.status),
          h.h1
            .class("mt-4 font-heading text-xl tracking-heading")
            .children("The panel did not load"),
          h.p
            .class("mt-2 text-sm wrap-anywhere text-muted-foreground")
            .children(sentenceOf(problem)),
          problem.requestId === null
            ? null
            : h.p
                .class("mt-2 text-2xs text-muted-foreground")
                .children(
                  "Reference ",
                  h.span.class("font-mono wrap-anywhere select-all").children(problem.requestId),
                ),
          h.div.class("mt-6 flex flex-wrap items-center justify-center gap-2").children(
            RetryButton(h, { key: "retry", props: { pending: options.pending } }),
            // No `data-link`: only a full load starts over, as every place in the panel fails alike.
            h.a
              .attr("href", "/")
              .class(buttonLook({ variant: "secondary", size: "sm" }))
              .children(Icon(h, "arrowLeft"), "Go home"),
          ),
        ),
    );
};
