import type { Component } from "effect/ui";
import type { Html } from "effect/ui/html";

import { ProblemBanner } from "./Callout.ts";
import { Spinner } from "./Icons.ts";

export const LazyPending = <M>(h: Html.H<M>, result: Component.Lazy.Result) =>
  result._tag === "Failure"
    ? ProblemBanner(h, { error: result.cause })
    : h.div
        .class("grid flex-1 place-items-center py-24")
        .children(Spinner(h, "text-muted-foreground"));
