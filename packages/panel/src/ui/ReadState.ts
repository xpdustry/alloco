import { AsyncResult } from "effect/reactivity";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ProblemBanner } from "./Callout.ts";
import { Spinner } from "./Icons.ts";

export const ReadState = <A, E, M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly result: AsyncResult.AsyncResult<A, E>;
    readonly what: string;
    /** Omit to let `ProblemBanner` run `RetryReads` automatically. */
    readonly onRetry?: M;
    readonly untracked?: boolean;
    readonly className?: string;
    readonly children: (value: A) => C;
  },
) => {
  const { result, what, onRetry, className = "in-data-[slot=card]:p-4" } = options;
  const value = retainedQueryValue(result);
  const retry = {
    ...(onRetry === undefined ? {} : { onPress: onRetry }),
    pending: result.waiting,
    untracked: options.untracked === true,
  };
  if (value === null)
    return [
      AsyncResult.isFailure(result)
        ? h.div
            .key(`${what}-failed`)
            .class(className)
            .children(
              ProblemBanner(h, { title: `Could not load ${what}`, error: result.cause, retry }),
            )
        : h.div
            .key(`${what}-loading`)
            .class("grid place-items-center py-10")
            .attr("data-awaited", "")
            .children(Spinner(h, "text-muted-foreground")),
    ];
  return [
    AsyncResult.isFailure(result)
      ? h.div
          .key(`${what}-outdated`)
          .class(className)
          .children(
            ProblemBanner(h, {
              title: `Could not refresh ${what}`,
              raised: false,
              error: result.cause,
              retry,
            }),
          )
      : null,
    h.div.key(`${what}-content`).class("contents").children(options.children(value)),
  ];
};

/** A read for a group: its trouble stands above the group's card, which holds rows only. */
export const groupRead = <
  A,
  E,
  M,
  const C extends View.Children<M>,
  const N extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly result: AsyncResult.AsyncResult<A, E>;
    readonly what: string;
    readonly onRetry?: M;
    /** What the value itself has to say, such as an upload that failed. */
    readonly notices?: (value: A) => N;
    readonly children: (value: A) => C;
  },
) => {
  const { result, what, onRetry } = options;
  const value = retainedQueryValue(result);
  const failed = AsyncResult.isFailure(result);
  return {
    notices: [
      failed
        ? h.div
            .key(`${what}-failed`)
            .class("contents")
            .children(
              ProblemBanner(h, {
                title: `Could not ${value === null ? "load" : "refresh"} ${what}`,
                raised: value === null,
                error: result.cause,
                retry: {
                  ...(onRetry === undefined ? {} : { onPress: onRetry }),
                  pending: result.waiting,
                },
              }),
            )
        : null,
      ...(value === null || options.notices === undefined ? [] : options.notices(value)),
    ],
    children: [
      value !== null
        ? h.div.key(`${what}-content`).class("contents").children(options.children(value))
        : failed
          ? null
          : h.div
              .key(`${what}-loading`)
              .class("grid place-items-center py-10")
              .attr("data-awaited", "")
              .children(Spinner(h, "text-muted-foreground")),
    ],
  };
};

export const sectionColumn = <M>(h: Html.H<M>) =>
  h.div.class("flex w-full min-w-0 flex-col gap-6 desk:gap-7");
