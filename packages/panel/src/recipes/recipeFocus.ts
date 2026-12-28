import * as Effect from "effect/Effect";
import { Command } from "effect/ui";

import { appeared } from "../browser/whenAppeared.ts";
import { keyOf, Path } from "./recipeText.ts";

export const recipeFieldId = (path: Path) =>
  `recipe-field-${keyOf(path).replace(/[^A-Za-z0-9_-]/gu, "_")}`;

const FIELD = "input,textarea,button,[contenteditable=true]";

/** Focuses the row of a closed sheet, or the row that adds another once the item went. */
export const FocusRow = Command.make("FocusRow", { args: { path: Path } }, ({ path }) =>
  Effect.map(
    appeared(
      () =>
        document.querySelector<HTMLElement>(`[data-row="${CSS.escape(keyOf(path))}"]`) ??
        document.querySelector<HTMLElement>(`[data-add="${CSS.escape(String(path[0]))}"]`),
    ),
    (row) => row?.focus(),
  ),
);

export const FocusField = Command.make("FocusField", { args: { path: Path } }, ({ path }) =>
  Effect.map(
    appeared(
      () => document.getElementById(recipeFieldId(path))?.querySelector<HTMLElement>(FIELD) ?? null,
    ),
    (field) => {
      field?.scrollIntoView({ block: "center" });
      field?.focus({ preventScroll: true });
    },
  ),
);
