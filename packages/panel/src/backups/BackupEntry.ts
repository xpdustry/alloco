import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { PlainButton } from "../ui/Button.ts";
import { DataSize } from "../ui/DataSize.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";

/** A mark that says what it stands for on hover, and on a tap. */
export const Note = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly look: string;
    readonly lines: ReadonlyArray<string>;
    readonly children: C;
  },
) =>
  InfoPopover(h, {
    key: options.key,
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: PlainButton(h), openOnHover: true, delay: 250 })
          .class("touch-target relative shrink-0 cursor-help rounded-sm focus-ring", options.look)
          .attr("aria-label", options.lines.join(". "))
          .children(options.children),
        popover
          .portal(h.div)
          ?.children(
            popover
              .positioner(h.div.class(INFO_POSITIONER))
              .children(
                popover
                  .popup(h.div.class(INFO_POPUP.note))
                  .children(options.lines.map((line) => h.p.key(line).children(line))),
              ),
          ) ?? null,
      ),
  });

/** One backup of a list, of a volume or of the node: what it is, how large, and its menu. */
export const BackupEntry = <M, const T extends View.Children<M>, const A extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly id: string;
    readonly icon: IconName;
    readonly kind: string;
    readonly sizeBytes: number | null;
    readonly children: T;
    readonly menu: A;
  },
) =>
  h.li
    .key(options.id)
    .class("flex min-h-14 items-center gap-3 px-4 py-2.5")
    .children(
      Note(h, {
        key: `kind:${options.id}`,
        look: "text-muted-foreground",
        lines: [options.kind],
        children: [Icon(h, options.icon)],
      }),
      h.div
        .class("min-w-0 flex-1 text-xs wrap-anywhere text-muted-foreground")
        .children(options.children),
      options.sizeBytes === null
        ? null
        : h.span
            .class("shrink-0 text-xs text-muted-foreground")
            .children(DataSize(h, { key: `size:${options.id}`, bytes: options.sizeBytes })),
      options.menu,
    );

export const BackupRows = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  label: string,
  rows: C,
) => h.ul.class("divide-y divide-border/60").attr("aria-label", label).children(rows);
