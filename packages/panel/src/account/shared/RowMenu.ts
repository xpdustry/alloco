import type { Html } from "effect/ui/html";

import type { IconName } from "../../ui/Icons.ts";
import { Menu } from "../../ui/Menu.ts";

export const RowMenu = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly toolbar?: boolean;
    readonly entries: ReadonlyArray<{
      readonly value: string;
      readonly label: string;
      readonly icon: IconName;
      readonly danger?: boolean;
      readonly disabled?: boolean;
      /** Why the entry is disabled. */
      readonly note?: string;
    }>;
    readonly onPick: (value: string) => M;
  },
) =>
  Menu(h, {
    key: options.key,
    props: {
      endsRow: true,
      toolbar: options.toolbar ?? false,
      label: options.label,
      entries: options.entries,
    },
    onEmit: { Picked: ({ value }) => options.onPick(value) },
  });
