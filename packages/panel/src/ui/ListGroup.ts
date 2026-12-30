import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Card } from "./Card.ts";
import { EmptyState } from "./EmptyState.ts";
import { FilterField } from "./FilterField.ts";
import { type Count, GroupHead, GroupNotices } from "./Group.ts";
import { holds } from "./holds.ts";
import type { IconName } from "./Icons.ts";
import { type Counted, ListCount } from "./ListCount.ts";
import { MoreRow } from "./MoreRow.ts";
import { NoMatch } from "./NoMatch.ts";

const isCounted = (count: Counted | string | Count): count is Counted =>
  typeof count === "object" && "many" in count;

const ListGroupHead = <M, const T extends View.Children<M>, const A extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly id?: string;
    readonly title?: string;
    readonly icon?: IconName;
    readonly description?: string;
    readonly count: Counted | string | Count | null;
    readonly tools: T;
    readonly actions?: A;
  },
) => {
  const { count } = options;
  if (options.title !== undefined) {
    return GroupHead(h, {
      id: options.id ?? h.id("list"),
      title: options.title,
      ...(options.icon === undefined ? {} : { icon: options.icon }),
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(count === null || isCounted(count) ? {} : { count }),
      toolbar: options.tools,
      ...(options.actions === undefined ? {} : { actions: options.actions }),
    });
  }
  return h.div
    .class("flex min-w-0 flex-wrap items-center gap-2 pointer-coarse:gap-y-3")
    .attr("data-slot", "group-head")
    .children(
      h.div
        .class("mr-auto flex min-h-8 items-center")
        .children(count !== null && isCounted(count) ? ListCount(h, count) : null),
      h.div
        .class("ml-auto flex min-w-0 flex-wrap items-center gap-2 pointer-coarse:gap-3")
        .children(options.actions ?? []),
      h.div
        .class(
          "order-last flex min-w-0 basis-full items-center gap-2 pointer-coarse:gap-3 *:data-quick-filter:min-w-0 *:data-quick-filter:flex-1",
        )
        .attr("data-slot", "group-toolbar")
        .children(options.tools),
    );
};

const listGroupBody = <
  M,
  const C extends View.Children<M>,
  const EmptyAction extends View.Children<M>,
>(
  h: Html.H<M>,
  options: {
    readonly empty: {
      readonly icon: IconName;
      readonly title: string;
      readonly description?: string;
      readonly action?: EmptyAction;
    } | null;
    readonly noMatch: {
      readonly title: string;
      readonly description?: string;
      readonly icon?: IconName;
      readonly clear?: string;
      readonly onClear: M;
    } | null;
    readonly more: {
      readonly state: "Available" | "Loading" | "Failed";
      readonly problem?: { readonly title: string; readonly error: unknown };
      readonly onPress: M;
    } | null;
    readonly children: C;
  },
) => {
  if (options.empty !== null) return [EmptyState(h, options.empty)];
  if (options.noMatch !== null) return [NoMatch(h, options.noMatch)];
  return [
    h.div.class("contents").children(options.children),
    options.more === null ? null : MoreRow(h, options.more),
  ];
};

export const ListGroup = <
  M,
  const T extends View.Children<M> = [],
  const A extends View.Children<M> = [],
  const C extends View.Children<M> = [],
  const EmptyAction extends View.Children<M> = [],
  const N extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly id?: string;
    readonly label: string;
    readonly title?: string;
    readonly icon?: IconName;
    readonly description?: string;
    readonly count?: Counted | string | Count | null;
    readonly filter?: {
      readonly label: string;
      readonly placeholder?: string;
      readonly value: string;
      readonly onUpdate: (value: string) => M;
      readonly onEnter?: M;
    };
    readonly toolbar?: T;
    readonly actions?: A;
    readonly empty?: {
      readonly icon: IconName;
      readonly title: string;
      readonly description?: string;
      readonly action?: EmptyAction;
    } | null;
    readonly noMatch?: {
      readonly title: string;
      readonly description?: string;
      readonly icon?: IconName;
      readonly clear?: string;
      readonly onClear: M;
    } | null;
    readonly more?: {
      readonly state: "Available" | "Loading" | "Failed";
      readonly problem?: { readonly title: string; readonly error: unknown };
      readonly onPress: M;
    } | null;
    readonly notices?: N;
    /** Without any, there is no card. */
    readonly children: C;
  },
) => {
  const { count = null, filter, empty = null, noMatch = null, more = null } = options;
  const tools = [
    filter === undefined ? null : FilterField(h, filter),
    ...(options.toolbar === undefined ? [] : [h.span.class("contents").children(options.toolbar)]),
  ];
  return h.section
    .class("@container/group flex min-w-0 flex-col gap-3")
    .attrs({
      "data-slot": "group",
      "aria-labelledby": options.title === undefined ? undefined : (options.id ?? h.id("list")),
      "aria-label": options.title === undefined ? options.label : undefined,
    })
    .children(
      ListGroupHead(h, {
        ...(options.id === undefined ? {} : { id: options.id }),
        ...(options.title === undefined ? {} : { title: options.title }),
        ...(options.icon === undefined ? {} : { icon: options.icon }),
        ...(options.description === undefined ? {} : { description: options.description }),
        count,
        tools,
        ...(options.actions === undefined ? {} : { actions: options.actions }),
      }),
      holds(options.notices) ? GroupNotices(h, options.notices ?? []) : null,
      empty !== null || noMatch !== null || holds(options.children)
        ? Card(h).children(listGroupBody(h, { empty, noMatch, more, children: options.children }))
        : null,
    );
};
