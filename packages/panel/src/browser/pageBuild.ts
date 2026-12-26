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

/** Reloads for `build`, once in the life of the tab. False after that, as a cache or a second node can still answer with another build. */
export const reloadFor = Effect.fn("PageBuild.reloadFor")(function* (build: string) {
  const first = yield* attempt(() => {
    const tried = (sessionStorage.getItem(RELOADED) ?? "").split("\n");
    if (tried.includes(build)) return false;
    sessionStorage.setItem(RELOADED, [...tried, build].join("\n"));
    return true;
  }, false);
  if (first) yield* Effect.sync(() => globalThis.location.reload());
  return first;
});
