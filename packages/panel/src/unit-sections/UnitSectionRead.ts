import { AsyncResult } from "effect/reactivity";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Spinner } from "../ui/Icons.ts";

export const UnitSectionRead = <M, A, E, const C extends View.Children<M>>(
  h: Html.H<M>,
  result: AsyncResult.AsyncResult<A, E>,
  options: {
    readonly what: string;
    readonly onRetry: M;
    readonly children: (value: A) => C;
  },
) => {
  const value = retainedQueryValue(result);
  return [
    AsyncResult.isFailure(result)
      ? h.div
          .key(`${options.what}-problem`)
          .class("in-data-[slot=card]:p-4")
          .children(
            ProblemBanner(h, {
              title: `Could not ${value === null ? "load" : "refresh"} ${options.what}`,
              raised: value === null,
              error: result.cause,
              retry: { onPress: options.onRetry, pending: result.waiting },
            }),
          )
      : value === null
        ? h.div
            .key(`${options.what}-loading`)
            .class("grid place-items-center py-10")
            .children(Spinner(h, "text-muted-foreground"))
        : null,
    value === null ? null : h.div.class("contents").children(options.children(value)),
  ];
};

export const sectionColumn = <M>(h: Html.H<M>) =>
  h.div.class("flex w-full min-w-0 flex-col gap-6 desk:gap-7");
