import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";

const keepFocus = (event: MouseEvent) => event.preventDefault();

/** Pressing a control inside leaves the focus, and a phone's keyboard, where they are. */
export const KeepsFocus = Mount.makeStream("KeepsFocus", {}, (node: HTMLElement) =>
  Stream.callback<never>(() =>
    Effect.acquireRelease(
      Effect.sync(() => node.addEventListener("mousedown", keepFocus)),
      () => Effect.sync(() => node.removeEventListener("mousedown", keepFocus)),
    ),
  ),
);

/** For what a press brings in the place of its own button. */
export const FocusFirstInput = Mount.makeStream("FocusFirstInput", {}, (row: HTMLElement) =>
  Stream.fromEffect(
    Effect.sync(() => {
      const input = row.querySelector("input");
      input?.focus({ preventScroll: true });
      input?.select();
    }),
  ).pipe(Stream.drain),
);
