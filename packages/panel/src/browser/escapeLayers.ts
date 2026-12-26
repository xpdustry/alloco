import * as Effect from "effect/Effect";
import { Component, Mount } from "effect/ui";
import { HtmlSubscription } from "effect/ui/html";

/** A popover, menu, select, tooltip, sheet or dialog the kit shows over the page. */
const OPEN_LAYER =
  '[style*="--transform-origin"] > [data-open], dialog[open], [role="dialog"][data-open], [role="alertdialog"][data-open]';

/**
 * While a layer is open, Escape closes only that layer. Page shortcuts see a modal until the key has
 * reached every listener, because the kit counts only `showModal()` dialogs as modal and a layer may
 * already be closed when the page's listener runs.
 */
const holdEscape = (view: Window) => {
  const onKeydown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing) return;
    if (view.document.querySelector(OPEN_LAYER) === null) return;
    const release = HtmlSubscription.holdModal(view.document.documentElement);
    view.setTimeout(release);
  };
  view.addEventListener("keydown", onKeydown, { capture: true });
  return () => view.removeEventListener("keydown", onKeydown, { capture: true });
};

export const EscapeLayers = Mount.make("EscapeLayers", {}, (root: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => holdEscape(root.ownerDocument.defaultView ?? window)),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.as(Component.noop)),
);
