import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Mount, type View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { arriveTogether } from "../browser/arriveTogether.ts";

/** Someone who waited this long would rather read what is there. */
const WAITS = "2 seconds";

const ArriveTogether = Mount.makeStream("ArriveTogether", {}, (node: HTMLElement) =>
  Stream.fromEffectDrain(
    Effect.acquireUseRelease(
      Effect.sync(() => arriveTogether(node)),
      () => Effect.sleep(WAITS),
      (stop) => Effect.sync(stop),
    ),
  ),
);

/** Stacked sections that show once each has its first read, or after two seconds. */
export const Together = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly className?: string;
    /** Off for a single list, whose own head can show before its rows. */
    readonly stacked?: boolean;
    readonly children: C;
  },
) => {
  const sections = h.div.class("contents", options.className).children(options.children);
  return options.stacked === false
    ? sections.key(options.key)
    : h.div
        .key(options.key)
        .class("arrives-together contents")
        .onMount(ArriveTogether())
        .children(
          h.span
            .class("sr-only")
            .attrs({ role: "status", "data-slot": "arriving" })
            .children("Loading…"),
          sections,
        );
};

/** Keeps its page waiting for what may still add, remove or resize something, such as a permission. */
export const Awaited = <M>(h: Html.H<M>, waits: boolean) =>
  waits ? h.div.key("awaited").attrs({ hidden: "", "data-awaited": "" }) : null;
