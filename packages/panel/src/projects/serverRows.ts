import { Html } from "effect/ui/html";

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
