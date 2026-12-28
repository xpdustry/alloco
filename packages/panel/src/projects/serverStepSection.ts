import type { View } from "effect/ui";
import { Html } from "effect/ui/html";

import { Glide } from "../ui/Glide.ts";

export const StepHeading = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  title: string,
  aside: C,
) =>
  h.div
    .class("flex flex-wrap items-center justify-between gap-2")
    .children(h.h3.class("text-sm font-medium").children(title), aside);

export const StepList = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: { readonly label: string; readonly className?: string; readonly children: C },
) =>
  Glide(h, {
    // An empty list adds no gap.
    className: "-mt-3",
    content: h.ul
      .class("not-empty:pt-3", options.className ?? "divide-y")
      .attr("aria-label", options.label),
    rows: true,
    children: options.children,
  });

export type RowList = "mounts" | "ports" | "variables";

const RemoveRow = Html.ref("CreateServerRemoveRow", "button");
const AddRow = Html.ref("CreateServerAddRow", "button");

export const removeRowRef = (list: RowList, id: number) => RemoveRow.at(`${list}-${id}`);
export const addRowRef = (list: RowList) => AddRow.at(list);

/** Where focus goes once a row is gone: the row that takes its place, or the button that adds one. */
export const focusAfterRemoval = (
  list: RowList,
  rows: ReadonlyArray<{ readonly id: number }>,
  id: number,
) => {
  const at = rows.findIndex((row) => row.id === id);
  const next = rows[at + 1] ?? rows[at - 1];
  return next === undefined ? addRowRef(list) : removeRowRef(list, next.id);
};
