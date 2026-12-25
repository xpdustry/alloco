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
