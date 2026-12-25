import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const attach = (emit: () => void) => {
  const listeners = new AbortController();
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key.toLowerCase() !== "b" || !(event.metaKey || event.ctrlKey)) return;
      if (event.altKey || event.shiftKey || event.defaultPrevented) return;
      if (document.querySelector("[data-slot=sidebar]") === null) return;
      event.preventDefault();
      emit();
    },
    { signal: listeners.signal },
  );
  return listeners;
};

/** Keeps a press made while the first screen is still being drawn, until the shell listens. */
export class SidebarKeys extends Context.Service<
  SidebarKeys,
  { readonly presses: Stream.Stream<void> }
>()("panel/SidebarKeys") {
  static readonly layer = Layer.effect(
    SidebarKeys,
    Effect.gen(function* () {
      const queue = yield* Queue.sliding<void>(1);
      yield* Effect.acquireRelease(
        Effect.sync(() => attach(() => Queue.offerUnsafe(queue, undefined))),
        (listeners) => Effect.sync(() => listeners.abort()),
      );
      return { presses: Stream.fromQueue(queue) };
    }),
  );
}
