import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Dismissal } from "effect/ui/kit";

import { Navigation } from "../navigation/Navigation.ts";

const HoldBack = Mount.makeStream("HoldBack", {}, (node: HTMLElement) =>
  Stream.unwrap(Effect.map(Navigation, ({ backs }) => backs)).pipe(
    Stream.merge(Dismissal.trackDismissal(node, { reasons: ["close-watcher"] })),
    Stream.map(() => ({ _tag: "Back" }) as const),
  ),
);

/**
 * While drawn, Back sends `dismiss` instead of leaving the page or closing the sheet below. Android
 * asks through a `CloseWatcher`, which the kit's menus and selects do not listen to.
 */
export const BackHolder = <M>(h: Html.H<M>, dismiss: M) =>
  h.span
    .key("back-holder")
    .attr("hidden", "")
    .onMount(Mount.map(HoldBack(), () => dismiss));
