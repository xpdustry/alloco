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

export const relativeTo = (child: string, parent: string) => Str.slice(parent.length + 1)(child);

export const longestPrefix = <A>(
  candidates: ReadonlyArray<A>,
  path: string,
  targetOf: (candidate: A) => string,
): A | undefined => {
  let best: A | undefined;
  for (const candidate of candidates) {
    const target = targetOf(candidate);
    if (isBelow(path, target) && (best === undefined || target.length > targetOf(best).length)) {
      best = candidate;
    }
  }
  return best;
};
