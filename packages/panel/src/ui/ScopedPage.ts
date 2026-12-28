import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";
import { CopyValue } from "./CopyValue.ts";
import { Page } from "./Page.ts";
import type { ShellKind } from "./Viewport.ts";

export const LINK_BUTTON =
  "touch-target relative inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-sm font-medium whitespace-nowrap focus-ring hover:bg-muted hover:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50 pointer-coarse:h-11";

export const TEXT_LINK =
  "touch-target relative rounded-sm underline underline-offset-4 focus-ring pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center";

export const CopyFrame = <M>(
  h: Html.H<M>,
  options: { readonly key: string; readonly text: string; readonly what: string },
) =>
  h.div
    .key(options.key)
    .class("min-w-0 rounded-lg border bg-muted/20 px-2.5 py-1.5 text-sm wrap-anywhere")
    .children(
      CopyValue(h, {
        key: options.key,
        props: { text: options.text, what: options.what, long: "wrap" },
      }),
    );

export const IdRow = <M>(
  h: Html.H<M>,
  options: {
    readonly shell: ShellKind;
    readonly id: { readonly text: string; readonly what: string };
  },
) =>
  options.shell === "phone"
    ? h.div
        .key("id-row")
        .class("flex min-h-11 items-center justify-between gap-4 px-4 text-sm")
        .children(
          h.span.class("text-muted-foreground").children(options.id.what),
          CopyValue(h, { key: "id", props: { ...options.id, long: "unfold" } }),
        )
    : null;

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
