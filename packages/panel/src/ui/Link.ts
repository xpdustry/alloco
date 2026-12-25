import type { Html } from "effect/ui/html";

import { panelHref } from "../navigation/routes.ts";

/** `section` changes the section of a screen that keeps its draft, so nothing asks about it. */
export type LinkKind = "push" | "replace" | "section" | "up" | "root";

export const Link = <M>(h: Html.H<M>, to: string, kind: LinkKind = "push") => {
  const href = panelHref(to);
  return h.a.attrs({ href, "data-link": kind, "data-to": href === to ? undefined : to });
};
