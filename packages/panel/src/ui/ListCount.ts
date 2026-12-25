import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";

export interface Counted {
  readonly shown: number;
  readonly total: number;
  readonly one: string;
  readonly many: string;
}

/** A count in words, for a list its page already names: "9 recipes", "2 of 9 recipes". */
export const ListCount = <M>(
  h: Html.H<M>,
  { shown, total, one, many }: Counted,
  className?: string,
) =>
  h.p
    .attr("role", "status")
    // Room for "11 of 11", so filtering the list moves nothing.
    .style({ minWidth: `${2 * `${total}`.length + 4 + many.length}ch` })
    .class(cn("shrink-0 text-xs text-muted-foreground tabular-nums", className))
    .children(
      `${shown}`,
      shown === total ? null : h.span.class("@max-sm/group:sr-only").children(` of ${total}`),
      ` ${total === 1 ? one : many}`,
    );
