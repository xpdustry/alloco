import type { Html } from "effect/ui/html";

import { Button } from "./Button.ts";
import { EmptyState } from "./EmptyState.ts";
import { FocusOnClick } from "./FilterField.ts";
import type { IconName } from "./Icons.ts";

/** A phone would open its keyboard for the field, so the title takes the focus there. */
const NEXT =
  ':root[data-shell="desktop"] [data-quick-filter] input, :root[data-shell="phone"] h2[tabindex]';

/** What a list says when its filter hides every row, with the way back to all of them. */
export const NoMatch = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly description?: string;
    readonly icon?: IconName;
    /** What the button says. "Clear filters" where more than one may be set. */
    readonly clear?: string;
    readonly onClear: M;
  },
) =>
  EmptyState(h, {
    icon: options.icon ?? "search",
    title: options.title,
    ...(options.description === undefined ? {} : { description: options.description }),
    className: "py-8",
    action: [
      Button(h, {
        onPress: options.onClear,
        children: [options.clear ?? "Clear filter"],
      }).onMount(FocusOnClick({ target: NEXT })),
    ],
  });
