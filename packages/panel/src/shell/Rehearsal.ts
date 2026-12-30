import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";
import type { Html } from "effect/ui/html";

import { listen } from "../browser/listen.ts";
import { Route } from "../navigation/routes.ts";
import type { ShellKind } from "../ui/Viewport.ts";
import { type Frame, screenOf } from "./screens.ts";

/** Says when nothing in a screen awaits its first read any more. */
const WatchWhole = Mount.makeStream("WatchWhole", {}, (node: HTMLElement) =>
  listen<{ readonly _tag: "Whole" }>((emit) => {
    const look = () => {
      if (node.querySelector("[data-awaited]") !== null) return;
      changes.disconnect();
      emit({ _tag: "Whole" });
    };
    const changes = new MutationObserver(look);
    changes.observe(node, { childList: true, subtree: true, attributeFilter: ["data-awaited"] });
    look();
    return () => changes.disconnect();
  }).pipe(Stream.take(1)),
);

const folderOnly = (search: string) => {
  const path = new URLSearchParams(search).get("path");
  return path === null ? "" : `?${new URLSearchParams({ path })}`;
};

/**
 * The route to rehearse, without what would open a dialog or take up a draft. Null for a screen that
 * does more than read when it opens, such as one that leads elsewhere or starts a draft.
 */
export const rehearsed = (route: Route, shell: ShellKind): Route | null => {
  switch (route._tag) {
    case "Fleet":
    case "Project":
    case "Organisations":
    case "Account":
    case "AgentToken":
    case "Recipes":
      return route;
    case "Feed":
      return Route.Feed({ ...route, search: "" });
    case "Server":
      return Route.Server({
        ...route,
        search: route.tab === "files" ? folderOnly(route.search) : "",
      });
    case "Organisation":
      return Route.Organisation({ ...route, roleId: null });
    case "Node":
      return Route.Node({ ...route, roleId: null });
    case "Recipe":
      return Route.Recipe({ ...route, revisionId: null });
    // On a desktop it only leads to the first of its pages.
    case "Settings":
      return shell === "phone" ? route : null;
    case "NewServer":
    case "NewRecipe":
    case "AgentPairing":
    case "NodeSetup":
    case "AcceptInvite":
    case "ShortLink":
    case "NotFound":
      return null;
  }
};

/**
 * The next screen, drawn out of sight while the one before is still up. It asks for all that it shows,
 * each read as soon as the one it depends on is in, so that the screen itself finds everything in the
 * cache and shows whole.
 */
export const Rehearsal = <M>(
  h: Html.H<M>,
  options: { readonly key: string; readonly frame: Frame; readonly onWhole: M },
) => {
  const route = rehearsed(options.frame.route, options.frame.shell);
  return route === null
    ? null
    : h.div
        .key(options.key)
        .attrs({ hidden: "", inert: "", "aria-hidden": "true", "data-rehearsal": "" })
        .onMount(Mount.map(WatchWhole(), () => options.onWhole))
        .children(screenOf(h, { ...options.frame, route, headed: route }));
};
