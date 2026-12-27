import type { Html } from "effect/ui/html";

import { PlainButton } from "./Button.ts";
import { ProblemBanner } from "./Callout.ts";
import { cn } from "./cn.ts";
import { Spinner } from "./Icons.ts";

/** The last row of a list that has more. All of it answers, so nobody has to aim at its words. */
export const MoreRow = <M>(
  h: Html.H<M>,
  options: {
    readonly state: "Available" | "Loading" | "Failed";
    readonly problem?: { readonly title: string; readonly error: unknown };
    readonly onPress: M;
  },
) => {
  const { state, problem, onPress } = options;
  const loading = state === "Loading";
  return h.div
    .key("more")
    .class("flex flex-col border-t border-border")
    .children(
      problem === undefined ? null : h.div.class("p-3 pb-1").children(ProblemBanner(h, problem)),
      PlainButton(h)
        .class(
          "relative flex min-h-11 w-full items-center justify-center px-4 text-sm font-medium focus-ring-inset transition-colors hover:bg-muted/50 active:bg-muted aria-disabled:cursor-default aria-disabled:hover:bg-transparent",
        )
        .attrs({
          "data-slot": "more-row",
          "aria-busy": loading ? "true" : undefined,
          "aria-disabled": loading ? "true" : undefined,
        })
        .on("click", () => (loading ? undefined : onPress))
        .children(
          h.span
            .class(cn(loading && "animate-grace-out"))
            .children(state === "Failed" ? "Try again" : "Load more"),
          loading ? Spinner(h, "pointer-events-none absolute inset-0 m-auto") : null,
        ),
    );
};
