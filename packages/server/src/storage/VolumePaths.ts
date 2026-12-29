import * as Arr from "effect/Array";
import * as Str from "effect/String";

/** Returns true for normalized absolute paths other than `/` (no empty, `.`, or `..` segments, no trailing slash). */
export const isNormalizedTarget = (path: string) => {
  if (!Str.startsWith("/")(path) || path === "/" || Str.endsWith("/")(path)) return false;
  return Arr.every(
    Arr.drop(Str.split(path, "/"), 1),
    (part) => part !== "" && part !== "." && part !== "..",
  );
};

export const isBelow = (child: string, parent: string) => Str.startsWith(`${parent}/`)(child);
