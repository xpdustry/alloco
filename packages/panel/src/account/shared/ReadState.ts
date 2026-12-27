import { AsyncResult } from "effect/reactivity";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { retainedQueryValue } from "../../api/retainedQueryValue.ts";
import { ProblemBanner } from "../../ui/Callout.ts";
import { Spinner } from "../../ui/Icons.ts";

export const ReadState = <A, E, M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly result: AsyncResult.AsyncResult<A, E>;
    readonly what: string;
    readonly onRetry: M;
    readonly untracked?: boolean;
    readonly className?: string;
    readonly children: (value: A) => C;
  },
) => {
  const { result, what, onRetry } = options;
  const value = retainedQueryValue(result);
  const retry = {
    onPress: onRetry,
    pending: result.waiting,
    untracked: options.untracked === true,
  };
  if (value === null)
    return [
      AsyncResult.isFailure(result)
        ? h.div
            .key("failed")
            .class(options.className)
            .children(
              ProblemBanner(h, { title: `Could not load ${what}`, error: result.cause, retry }),
            )
        : h.div
            .key("loading")
            .class("grid place-items-center py-10")
            .attr("data-awaited", "")
            .children(Spinner(h, "text-muted-foreground")),
    ];
  return [
    AsyncResult.isFailure(result)
      ? h.div
          .key("outdated")
          .class(options.className)
          .children(
            ProblemBanner(h, {
              title: `Could not refresh ${what}`,
              raised: false,
              error: result.cause,
              retry,
            }),
          )
      : null,
    h.div.key("content").class("contents").children(options.children(value)),
  ];
};
