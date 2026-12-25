import * as Effect from "effect/Effect";
import { Command } from "effect/ui";

import { keyOf, Path } from "./recipeText.ts";

/** A closing or opening dialog places focus in an animation frame of its own. */
const SETTLES_AFTER = 2;
/** A list behind a new address takes a moment to appear. */
const GIVES_UP_AFTER = 60;

const appeared = (find: () => HTMLElement | null) =>
  Effect.callback<HTMLElement | null>((resume) => {
    let frames = 0;
    let frame = 0;
    const look = () => {
      frames += 1;
      const found = frames < SETTLES_AFTER ? null : find();
      if (found !== null || frames === GIVES_UP_AFTER) resume(Effect.succeed(found));
      else frame = requestAnimationFrame(look);
    };
    frame = requestAnimationFrame(look);
    return Effect.sync(() => cancelAnimationFrame(frame));
  });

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
