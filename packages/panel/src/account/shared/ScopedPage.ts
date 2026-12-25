import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { cn } from "../../ui/cn.ts";
import { CopyValue } from "../../ui/CopyValue.ts";
import { Page } from "../../ui/Page.ts";

const SCOPES = {
  org: { label: "Organisation", tint: "text-scope-org" },
  node: { label: "Node", tint: "text-scope-node" },
  you: { label: "You", tint: "text-scope-you" },
} as const;

type PageOptions<M> = Parameters<typeof Page<M, View.Children<M>>>[1];

export const ScopedPage = <
  M,
  const C extends View.Children<M>,
  const F extends View.Children<M> = [],
  const A extends View.Children<M> = [],
  const P extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: Pick<PageOptions<M>, "shell" | "title" | "up" | "width" | "pane" | "about"> & {
    readonly scope: keyof typeof SCOPES;
    readonly owner: string | null;
    readonly id?: { readonly text: string; readonly what: string } | undefined;
    readonly facts?: F;
    /** Replaces the scope and its owner in a phone's header. */
    readonly phoneMeta?: string | null;
    readonly actions?: A;
    readonly phoneActions?: P;
    readonly children: C;
  },
) => {
  const { scope, owner, id, facts, phoneMeta, children, ...page } = options;
  const { label, tint } = SCOPES[scope];
  const place = [
    h.span.class(cn("shrink-0 font-semibold", tint)).children(label),
    owner === null ? null : h.span.class("truncate").children(owner),
  ];
  const meta =
    id === undefined ? facts : [CopyValue(h, { key: "page-id", props: { ...id, long: "unfold" } })];
  return h.div
    .class("contents")
    .attr("data-scope", scope)
    .children(
      Page(h, {
        ...page,
        eyebrow: place,
        ...(meta === undefined ? {} : { meta }),
        phoneMeta: phoneMeta === undefined ? place : [phoneMeta],
        children: [
          options.shell === "phone" && options.about !== undefined
            ? h.p
                .key("about")
                .class("-mb-2 text-xs text-pretty text-muted-foreground")
                .children(options.about)
            : null,
          h.div.key("body").class("contents").children(children),
        ],
      }),
    );
};
