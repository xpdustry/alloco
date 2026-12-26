import * as Str from "effect/String";

import type { ShellKind } from "../ui/Viewport.ts";
import type { Place } from "./Navigation.ts";
import { parseRoute, screenKey, standing } from "./routes.ts";

/** How a place comes in over the one before it. */
export type ScreenMove = "forward" | "back" | "across";

type Spot = Pick<Place, "path" | "search">;

const folderIn = ({ search }: Spot) => {
  const query = new URLSearchParams(search);
  return query.get("file") ?? query.get("path") ?? "";
};

const foldersDeep = (place: Spot) =>
  Math.max(1, folderIn(place).split("/").filter(Str.isNonEmpty).length);

export const tabIn = ({ path, search }: Spot) => {
  const route = parseRoute(path + search);
  return "tab" in route ? route.tab : null;
};

export const screenIn = ({ path, search }: Spot) => screenKey(parseRoute(path + search));

/** Another screen, section, folder or file. The same place can have a long and a short path. */
export const isElsewhere = (from: Spot, to: Spot) =>
  screenIn(from) !== screenIn(to) || folderIn(from) !== folderIn(to) || tabIn(from) !== tabIn(to);

/** Whether a screen stays until the next is ready. A desktop shows a folder and its file side by side. */
export const isHeld = (from: Spot, to: Spot, shell: ShellKind) =>
  isElsewhere(from, to) &&
  (shell === "phone" || from.path !== to.path || tabIn(from) !== tabIn(to));

export const moveBetween = (from: Place, to: Place): ScreenMove => {
  const steps = to.idx - from.idx;
  const left = standing(parseRoute(from.path));
  const entered = standing(parseRoute(to.path));
  const deeper =
    from.path === to.path ? foldersDeep(to) - foldersDeep(from) : entered.depth - left.depth;
  if (deeper > 0 && steps >= 0) return "forward";
  if (deeper < 0 && (entered.root === left.root || steps === -1)) return "back";
  return "across";
};
