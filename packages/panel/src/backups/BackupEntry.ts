import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { DataSize } from "../ui/DataSize.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { InfoNote } from "../ui/InfoNote.ts";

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
      InfoNote(h, {
        key: `kind:${options.id}`,
        label: options.kind,
        look: "text-muted-foreground",
        children: [Icon(h, options.icon)],
        note: [options.kind],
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
