import { AsyncResult } from "effect/reactivity";
import type { Query, View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Spinner } from "../ui/Icons.ts";

interface Paged<Item, E> {
  readonly items: ReadonlyArray<Item>;
  readonly more: Query.More<E>;
}

export const PagedList = <M, Item, E, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly read: AsyncResult.AsyncResult<Paged<Item, E>, E>;
    readonly what: string;
    readonly onRetry: M;
    readonly onLoadMore: M;
    readonly children: (items: ReadonlyArray<Item>) => C;
  },
) => {
  const { read, what } = options;
  const list = retainedQueryValue(read);
  return h.div.class("flex min-w-0 flex-col").children(
    AsyncResult.isFailure(read)
      ? h.div.class("p-3").children(
          ProblemBanner(h, {
            title: `Could not ${list === null ? "load" : "refresh"} ${what}`,
            error: read.cause,
            retry: { onPress: options.onRetry, pending: read.waiting },
          }),
        )
      : null,
    AsyncResult.isInitial(read)
      ? h.div
          .class("grid place-items-center py-12")
          .attrs({ role: "status", "aria-label": `Loading ${what}` })
          .children(Spinner(h, "text-muted-foreground"))
      : null,
    list === null ? null : options.children(list.items),
    list === null || list.more._tag === "End"
      ? null
      : h.div.class("flex flex-col items-center gap-3 border-t border-border p-2").children(
          list.more._tag === "Failed"
            ? h.div.class("w-full").children(
                ProblemBanner(h, {
                  title: `Could not load older ${what}`,
                  error: list.more.error,
                }),
              )
            : null,
          Button(h, {
            size: "sm",
            variant: "ghost",
            loading: list.more._tag === "Loading",
            onPress: options.onLoadMore,
            children: [list.more._tag === "Failed" ? "Try again" : "Load more"],
          }),
        ),
  );
};
