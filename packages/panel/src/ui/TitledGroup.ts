import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Card } from "./Card.ts";
import { type Count, GroupHead, GroupNotices } from "./Group.ts";
import { holds } from "./holds.ts";
import type { IconName } from "./Icons.ts";

export const TitledGroup = <
  M,
  const C extends View.Children<M>,
  const D extends View.Children<M> = [],
  const T extends View.Children<M> = [],
  const A extends View.Children<M> = [],
  const S extends View.Children<M> = [],
  const F extends View.Children<M> = [],
  const N extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly id: string;
    readonly icon: IconName;
    readonly title: string;
    readonly count?: string | Count | undefined;
    readonly description?: string;
    /** A description that needs more than text. */
    readonly about?: D;
    /** What is true now, on a line under the title. */
    readonly facts?: F;
    readonly toolbar?: T;
    readonly actions?: A;
    readonly notices?: N;
    /** Without any, there is no card. */
    readonly children: C;
    /** The dialogs its rows open. */
    readonly dialogs?: S;
  },
) =>
  h.section
    .class("@container/group flex min-w-0 scroll-mt-screen flex-col gap-3")
    .attrs({ "data-slot": "group", "aria-labelledby": options.id })
    .children(
      GroupHead(h, {
        id: options.id,
        icon: options.icon,
        title: options.title,
        count: options.count,
        ...(options.description === undefined ? {} : { description: options.description }),
        ...(options.about === undefined ? {} : { about: options.about }),
        ...(options.facts === undefined ? {} : { facts: options.facts }),
        ...(options.toolbar === undefined ? {} : { toolbar: options.toolbar }),
        ...(options.actions === undefined ? {} : { actions: options.actions }),
      }),
      holds(options.notices) ? GroupNotices(h, options.notices ?? []) : null,
      holds(options.children) ? Card(h).children(options.children) : null,
      options.dialogs === undefined ? null : h.div.class("contents").children(options.dialogs),
    );
