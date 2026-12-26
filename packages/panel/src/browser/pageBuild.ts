import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { attempt } from "./keptDraft.ts";

/** The build of the node that served this page. Null on the dev server, which reloads by itself. */
export const PageBuild = Context.Reference<string | null>("panel/PageBuild", {
  defaultValue: () => null,
});

export const readPageBuild = () =>
  document.querySelector('meta[name="alloco-build"]')?.getAttribute("content") ?? null;

const RELOADED = "alloco:reloaded-for-build";

/** Ends the memory of a reload that brought the build it was for. */
export const settleReload = (loaded: string | null) =>
  attempt(() => {
    if (loaded !== null && sessionStorage.getItem(RELOADED) === loaded)
      sessionStorage.removeItem(RELOADED);
  }, undefined);

/** Reloads for `build`, once. False when that was tried before, as a cache can still answer with the old page. */
export const reloadFor = Effect.fn("PageBuild.reloadFor")(function* (build: string) {
  const first = yield* attempt(() => {
    if (sessionStorage.getItem(RELOADED) === build) return false;
    sessionStorage.setItem(RELOADED, build);
    return true;
  }, false);
  if (first) yield* Effect.sync(() => globalThis.location.reload());
  return first;
});
