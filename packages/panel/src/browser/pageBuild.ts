import * as Context from "effect/Context";

/** The build of the node that served this page. Null on the dev server, which reloads by itself. */
export const PageBuild = Context.Reference<string | null>("panel/PageBuild", {
  defaultValue: () => null,
});

export const readPageBuild = () =>
  document.querySelector('meta[name="alloco-build"]')?.getAttribute("content") ?? null;
