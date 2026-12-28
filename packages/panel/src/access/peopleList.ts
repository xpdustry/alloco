import type { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import type { Html } from "effect/ui/html";

import { Badge } from "../ui/Badge.ts";

export const SectionFold = Schema.Struct({ id: Schema.String, open: Schema.Boolean });
export type SectionFold = typeof SectionFold.Type;

export const toggleFold = (
  folds: ReadonlyArray<SectionFold>,
  id: string,
  open: boolean,
): Array<SectionFold> => [...folds.filter((each) => each.id !== id), { id, open }];

export const isFoldOpen = (
  folds: ReadonlyArray<SectionFold>,
  id: string,
  filtering: boolean,
  firstId: string | undefined,
) => folds.find((each) => each.id === id)?.open ?? (filtering || id === firstId);

export const toggleOpenedPerson = (
  opened: ReadonlyArray<Ids.PersonId>,
  personId: Ids.PersonId,
  open: boolean,
): Array<Ids.PersonId> =>
  open ? [...opened, personId] : opened.filter((each) => each !== personId);

export const Face = <M>(h: Html.H<M>, name: string) =>
  h.span
    .class(
      "relative flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-2xs text-muted-foreground select-none after:absolute after:inset-0 after:rounded-full after:border after:border-border after:mix-blend-darken dark:after:mix-blend-lighten",
    )
    .attr("aria-hidden", "true")
    .children(name.slice(0, 2).toUpperCase());

export const PersonBadges = <M>(
  h: Html.H<M>,
  options: { readonly username: string; readonly isMe: boolean; readonly disabled: boolean },
) => [
  h.span.class("min-w-0 font-medium wrap-anywhere").children(options.username),
  options.isMe ? Badge(h, { variant: "outline" }).children("You") : null,
  options.disabled ? Badge(h, { variant: "destructive" }).children("Disabled") : null,
];
